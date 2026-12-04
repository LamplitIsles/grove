"""Bounded project operations used by Grove; never an HTTP file proxy."""
import base64
import json
import os
import stat
import subprocess
import sys
import selectors
import signal
import time

MAX_BYTES = 20 * 1024 * 1024


def interrupted(signum, frame):
    raise SystemExit(1)


signal.signal(signal.SIGHUP, interrupted)
signal.signal(signal.SIGTERM, interrupted)


def tool(argv, env=None, timeout=8, budget=512 * 1024):
    # Native exec-server owns the entire process group. Keep its tool children
    # in that group so process/terminate also stops them. SSH keeps its
    # existing separate group and signal-driven cleanup.
    own_group = not request.get('execGroup', False)
    process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               env=env, start_new_session=own_group)
    streams = {process.stdout: bytearray(), process.stderr: bytearray()}
    selector = selectors.DefaultSelector()
    deadline = time.monotonic() + timeout
    try:
        for stream in streams:
            selector.register(stream, selectors.EVENT_READ)
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(argv, timeout)
            for key, mask in selector.select(remaining):
                data = os.read(key.fileobj.fileno(), min(65536, budget + 1))
                budget -= len(data)
                if budget < 0:
                    raise ValueError('Project tool output exceeds its read budget')
                if data:
                    streams[key.fileobj].extend(data)
                else:
                    selector.unregister(key.fileobj)
        code = process.wait(timeout=max(0.001, deadline - time.monotonic()))
        return subprocess.CompletedProcess(argv, code, bytes(streams[process.stdout]), bytes(streams[process.stderr]))
    finally:
        selector.close()
        if not own_group and sys.exc_info()[0] is not None:
            # An executor-owned group can contain tool grandchildren that keep
            # its pipes open. On failure, stop the whole group, including this
            # reader, rather than returning while descendants remain alive.
            os.killpg(os.getpgrp(), signal.SIGKILL)
        try:
            if own_group:
                os.killpg(process.pid, signal.SIGKILL)
            else:
                process.kill()
        except ProcessLookupError:
            pass
        process.wait()
        process.stdout.close()
        process.stderr.close()


def within(root, target):
    return target.startswith(root.rstrip('/') + '/')


def canonical(path):
    result = os.path.realpath(path)
    os.stat(result)
    return result


def worktree(path, exact=False):
    if not isinstance(path, str) or not os.path.isabs(path) or '\0' in path:
        raise ValueError('Cannot verify worktree')
    input_path = canonical(path)
    if not os.path.isdir(input_path):
        raise ValueError('Cannot verify worktree')
    result = tool([request['og'], 'project', 'resolve-worktree', path])
    result.check_returncode()
    value = json.loads(result.stdout)
    if (not isinstance(value, dict) or set(value) != {'project', 'worktree'} or
        not isinstance(value['project'], str) or not value['project'] or
        not isinstance(value['worktree'], str) or not os.path.isabs(value['worktree'])):
        raise ValueError('Cannot verify worktree')
    root = value['worktree']
    if (os.path.normpath(root) != root or canonical(root) != root or
        not (input_path == root or within(root, input_path)) or
        (exact and input_path != root)):
        raise ValueError('Cannot verify worktree')
    return value


def read(root, target, extensions, max_bytes=MAX_BYTES, expected=None):
    if os.path.realpath(root) != root:
        raise ValueError('Preview directory changed')
    resolved = canonical(target)
    if expected is not None and resolved != expected:
        raise ValueError('Preview file changed')
    if not within(root, resolved):
        raise ValueError('File is outside the preview directory')
    if os.path.splitext(resolved)[1].lower() not in extensions:
        raise ValueError('File type is not supported')
    fd = os.open(resolved, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('Only regular files can be previewed')
        if info.st_size > max_bytes:
            raise ValueError('File exceeds 2 MiB' if max_bytes < MAX_BYTES else 'File exceeds 20 MiB')
        data = bytearray()
        while len(data) <= info.st_size:
            chunk = os.read(fd, min(65536, info.st_size + 1 - len(data)))
            if not chunk:
                break
            data.extend(chunk)
        if len(data) > info.st_size or len(data) > max_bytes:
            raise ValueError('File changed while reading; retry')
        if os.path.realpath(root) != root or os.path.realpath(target) != resolved:
            raise ValueError('Preview directory changed')
        return {'canonical': resolved, 'bytes': base64.b64encode(data).decode('ascii')}
    finally:
        os.close(fd)


def run(request):
    operation = request['operation']
    if operation in ('checkout-open', 'checkout-resolve'):
        project, branch = request['project'], request['branch']
        if any(not isinstance(v, str) or not v or v.startswith('-') or '\0' in v for v in (project, branch)):
            raise ValueError('Invalid project read')
        try:
            result = tool([request['og'], 'project', operation, project, branch], timeout=120 if operation == 'checkout-open' else 8)
        except FileNotFoundError:
            return {'error': 'Checkout command unavailable'}
        if result.returncode:
            if result.returncode < 0:
                return {'error': 'Checkout outcome is unknown'}
            detail = result.stderr.decode('utf-8', errors='replace').lower()
            if 'initializer failed' in detail:
                return {'error': 'Checkout initialization failed'}
            if ('initializer outcome unknown' in detail or
                ('checkout creation outcome' in detail and 'unknown' in detail) or
                ('initializer completion' in detail and 'requires inspection' in detail)):
                return {'error': 'Checkout outcome is unknown'}
            if 'invalid branch' in detail:
                return {'error': 'Invalid checkout branch'}
            if 'uncommitted changes' in detail:
                return {'error': 'Registered checkout has uncommitted changes'}
            if 'not ready' in detail:
                return {'error': 'Checkout is not ready'}
            return {'error': 'Checkout command failed'}
        value = json.loads(result.stdout)
        if (not isinstance(value, dict) or set(value) != {'project', 'branch', 'path'} or
            value['project'] != project or value['branch'] != branch or
            not isinstance(value['path'], str) or not os.path.isabs(value['path']) or
            os.path.normpath(value['path']) != value['path'] or canonical(value['path']) != value['path'] or
            not os.path.isdir(value['path']) or
            (not request['worktree'] and canonical(request['registered']) != value['path'])):
            raise ValueError('Invalid project read')
        return value
    if operation == 'canonical-directories':
        paths = request['paths']
        if (not isinstance(paths, list) or not paths or len(paths) > 1000 or
            any(not isinstance(path, str) or not os.path.isabs(path) or '\0' in path for path in paths)):
            raise ValueError('Invalid project read')
        roots = []
        for path in paths:
            try:
                root = canonical(path)
            except FileNotFoundError:
                roots.append(None)
                continue
            if not os.path.isdir(root):
                raise ValueError('Invalid project read')
            roots.append(root)
        return {'paths': roots}
    if operation == 'resolve-worktree':
        return worktree(request['path'], request.get('exact', False))
    if operation == 'projects':
        try:
            result = tool([request['og'], 'project', 'list', '--json'])
            result.check_returncode()
            return json.loads(result.stdout)
        except (OSError, ValueError, subprocess.SubprocessError):
            return {'error': 'Project catalogue is unavailable. Check og and its project registration on this device.'}
    if operation == 'branch':
        env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        env.update(LC_ALL='C', GIT_OPTIONAL_LOCKS='0', GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1')
        def git(*args):
            return tool(['git', '-C', request['path'], *args], timeout=3, budget=65536, env=env)
        result = git('symbolic-ref', '--quiet', 'HEAD')
        if result.returncode == 0:
            return {'branch': result.stdout.decode().strip().removeprefix('refs/heads/')}
        if result.returncode == 1:
            result = git('rev-parse', '--short', 'HEAD')
            result.check_returncode()
            return {'branch': '@' + result.stdout.decode().strip()}
        if result.returncode == 128 and result.stderr.startswith(b'fatal: not a git repository'):
            return {'branch': None}
        raise ValueError('Could not read project branch')
    if operation == 'preview-grant':
        target = canonical(request['target'])
        roots = []
        for path in request['allowed']:
            try:
                roots.append(canonical(path))
            except OSError:
                pass
        # The registry is read on this same device. Failure retains the session
        # directory, matching the existing local preview authorization contract.
        if not any(within(root, target) for root in roots):
            catalogue = run(dict(request, operation='projects'))
            if isinstance(catalogue, dict) and isinstance(catalogue.get('projects'), list):
                for project in catalogue['projects']:
                    if isinstance(project, dict) and project.get('archived', False) is False:
                        path = project.get('path')
                        if isinstance(path, str) and path.startswith('/'):
                            try:
                                roots.append(canonical(path))
                            except OSError:
                                pass
        if not any(within(root, target) for root in roots):
            try:
                linked = worktree(os.path.dirname(target))
                if within(linked['worktree'], target):
                    roots.append(linked['worktree'])
            except (OSError, ValueError, subprocess.SubprocessError):
                pass
        if not any(within(root, target) for root in roots):
            raise ValueError('File is outside the session and registered project directories')
        root = os.path.dirname(target)
        result = read(root, target, request['extensions'], min(request.get('maxBytes', MAX_BYTES), MAX_BYTES), expected=target)
        return dict(result, root=root)
    if operation == 'preview-read':
        return read(request['root'], request['target'], request['extensions'], min(request.get('maxBytes', MAX_BYTES), MAX_BYTES), request.get('expected'))
    raise ValueError('Unsupported project read')


try:
    request = json.loads(base64.b64decode(sys.argv[1], validate=True))
    print(json.dumps(run(request)))
except ValueError as error:
    safe = {
        'Preview directory changed', 'Preview file changed', 'File is outside the preview directory',
        'Only regular files can be previewed', 'File exceeds 20 MiB', 'File exceeds 2 MiB',
        'File changed while reading; retry', 'File type is not supported',
        'File is outside the session and registered project directories',
        'Could not read project branch', 'Unsupported project read',
    }
    print(json.dumps({'error': str(error) if str(error) in safe else 'Invalid project read'}))
except (OSError, subprocess.SubprocessError):
    print(json.dumps({'error': 'Project file or tool is unavailable; check the device and retry'}))

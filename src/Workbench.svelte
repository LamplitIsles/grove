<script lang="ts">
  import * as Sidebar from "$lib/components/ui/sidebar/index.js";
  import { preferences } from "./connection";
  import { retireQueue } from "./queue-replica";
  import App from "./App.svelte";
  import AuthGate from "./AuthGate.svelte";
  import { onMount } from "svelte";
  import type { Human } from "./contracts";
  import * as m from "./paraglide/messages";
  let open = $state(preferences.sidebarOpen);
  let status = $state<"loading" | "signed_in" | "signed_out" | "error">("loading");
  let user = $state<Human | undefined>();
  let colors = $state<string[]>([]);
  let authGeneration = 0;
  async function refresh() {
    const generation = ++authGeneration;
    status = "loading";
    try {
      const response = await fetch("/api/auth/status", { cache: "no-store" });
      if (!response.ok) throw new Error("Unable to connect");
      const result = await response.json();
      if (generation !== authGeneration) return;
      user = result.user;
      colors = Array.isArray(result.colors) ? result.colors : [];
      status = result.state === "signed_in" && user ? "signed_in" : "signed_out";
    } catch { if (generation === authGeneration) status = "error"; }
  }
  function signedOut() {
    ++authGeneration;
    user = undefined;
    status = "signed_out";
  }
  async function checkSession(revoked: boolean) {
    if (!user) return;
    const generation = authGeneration;
    const previous = user.id;
    if (revoked) {
      signedOut();
      retireQueue(previous);
      return;
    }
    try {
      const response = await fetch("/api/auth/status", { cache: "no-store" });
      if (!response.ok) return;
      const result = await response.json();
      if (generation !== authGeneration) return;
      if (result.state !== "signed_in" || result.user?.id !== previous) {
        signedOut();
        if (result.state === "signed_in") retireQueue(previous);
      }
    } catch { /* A temporary network outage is not proof of logout. */ }
  }
  onMount(() => { void refresh(); });
</script>

{#if status === "signed_in" && user}
<Sidebar.Provider bind:open onOpenChange={value => preferences.sidebarOpen = value} class="grove-shell">
  <App {user} {colors} onlogout={signedOut} ondisconnect={checkSession} />
</Sidebar.Provider>
{:else if status === "signed_out"}<AuthGate onauthenticated={refresh} />
{:else if status === "error"}<main class="auth-screen"><button onclick={refresh}>{m.connect_retry()}</button></main>
{:else}<main class="auth-screen" aria-busy="true">{m.auth_loading()}</main>{/if}

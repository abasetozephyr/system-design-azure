# Global Live Streaming Design Kit

Follow a European broadcast to US and Australian viewers, compare two very different billion-user workloads, and run an exact global leaderboard through an outage.

| Resource | What it covers |
| --- | --- |
| [System design](system-design.md) | End-to-end media delivery, SLOs, traffic routing, capacity, storage and contracts. |
| [Java internals](internals.md) | Session state and the timing wheel, cross-region checkpoints/sealed batches, stream and account ranking. |
| [Java 17 reference](LiveStreamingEngine.java) | Dependency-free reference and executable checks using the same fixture as the browser. |
| [Azure deployment](azure-deployment-design.md) | Region and cell topology, infrastructure modules, resource sizing, costs, escalation and rollout gates. |

From the repository root:

```sh
npm ci
npm run dev                 # open http://localhost:5173/live-streaming/
```

Try **Cut reporting** under **Live operations**. Wait for the next five-second cut (or pause and step), then confirm both readers have the same stale version while the media part counter advances. Turn on **Viral stream**, then **Reconnect reports** and observe the new rank. **Duplicate batch** and **Reorder EU batches** demonstrate replay and cut ordering. Both readers are rendered against one simulator, not two live networks. No camera, cloud keys or production media backend are needed.

```sh
npm run typecheck
npx --no-install vitest run live-streaming/lab/src
java live-streaming/LiveStreamingEngine.java  # JDK 17+
npm run build
node live-streaming/check-build.mjs
```

The build check verifies generated entry and asset paths at `/` and `/system-design-azure/`. The [CI workflow](../.github/workflows/live-streaming-check.yml) runs the same checks. The capacity calculator is a sizing illustration, not a benchmark or a production provisioning recipe.

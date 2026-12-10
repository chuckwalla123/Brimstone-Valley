# Multiplayer Scaling Plan

## Selected Model

Each online match has exactly one authoritative owner: the server process that creates it. That process owns its `activeMatches`, `matchStates`, execution queues, and timers until the match ends.

Classic and FFA3 matchmaking selects queued players across Machines and deterministically makes the earliest queued candidate's Machine the owner. Players connected elsewhere remain remote socket proxies: match-bound input is routed to the owner, while room broadcasts return through the Redis adapter. Redis is coordination transport, not a live mutable battle-state store.

## Why This Is Safe

- A match never has two processes applying moves or advancing timers.
- Round execution stays ordered by the existing acknowledgement queue.
- Classic and FFA3 players can reconnect to the match owner during the 60-second grace period, even when their new socket connects to another Machine. A process restart still loses the owner's in-memory match.
- Redis adapter broadcasts work across Machines without granting another Machine authority over a match.

## Current Redis Setup

`REDIS_URL` enables the Socket.IO Redis adapter at startup. The health endpoint reports the connection state:

```text
GET /health
```

The response includes `redisAdapterReady` and `matchOwnership: "single-process-owner"`. A deployment with `REDIS_URL` configured fails at startup when Redis cannot be reached. This flag only confirms adapter initialization; it does not prove that Redis is still connected or that other Machines are visible.

The Fly deployment uses a private, password-protected standalone Redis Machine in the `brimstonevalley-redis` app. It is an ephemeral coordination service, not storage for live matches. It has no public IP, and its password and configuration are stored as Fly secrets. It is a single point of failure: if it goes down, cross-Machine coordination is unavailable until it recovers.

The previous Upstash endpoint returned inconsistent `PUBSUB NUMSUB` counts across connections. The Socket.IO Redis adapter relies on those counts for acknowledged server-side events, so a connected adapter could still fail to discover remote lobbies. Verify both Machines through `GET /health/cluster`: each should report `adapterServerCount: 2` and list the other Machine as a peer.

Betting lobbies follow the same owner model. A lobby remains in memory on its creator's Machine; Socket.IO server-side events use Redis to:

- merge public-lobby listings across Machines;
- route joins, player actions, reconnects, and disconnects to the owning Machine;
- deliver lobby state directly to each participant's socket, including sockets connected to another Machine.

The public browser refreshes by request rather than receiving a local-only global broadcast. This avoids overwriting remote lobby entries and avoids publishing an entire lobby directory for every lobby-state update.

Socket.IO traffic is serialized event data only. Redis does not receive image, audio, animation, or other static game assets. Betting, classic, and FFA3 battle playback send one compact baseline state per playback batch or reconnect, then authoritative changed-tile deltas and action events. Immutable hero display/configuration data is hydrated from the client bundle rather than resent in each update. Classic and FFA3 clients request the current full step if they receive a delta without its matching baseline.

## Scaling Rules

1. Keep two Machines running only while `/health/cluster` confirms that each sees the other through Redis.
2. Socket.IO is WebSocket-only. This avoids load-balancer affinity requirements for the polling transport.
3. Classic and FFA3 queues can span Machines through owner routing; League4 matchmaking remains local. Betting lobbies can also span Machines through owner routing.
4. Watch queue wait time, memory, CPU, disconnect rate, and match completion logs before adding more Machines.
5. Do not move `matchStates`, `matchExecutionState`, league timers, or live betting simulations into Redis as independent fields. That would create multi-writer races.

## Current Limitation

Betting, classic, and FFA3 ownership work across Machines, but neither a lobby nor a match migrates if its owner restarts. A restart remains a disconnect outcome. League4 remains local-only and is deliberately excluded from standard-match routing.

## Later Improvement

Keep the selected owner as the only writer; do not distribute a match's mutable state across multiple server processes.
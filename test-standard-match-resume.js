import assert from 'node:assert/strict';
import { resumeStandardMatch } from './server/standardMatchResume.js';

const makeSocket = () => ({
  connected: true,
  data: {},
  events: [],
  async join(room) { this.events.push(['join', room]); },
  emit(event, payload) { this.events.push([event, payload]); },
});

{
  const socket = makeSocket();
  const payload = { matchId: 'local-match', side: 'p2', state: {} };
  const result = await resumeStandardMatch(socket, {
    resumeLocal: s => { s.data.matchId = payload.matchId; return payload; },
    requestRemote: () => assert.fail('Unexpected cluster lookup'),
    attachRemote: () => assert.fail('Unexpected remote attachment'),
    disconnectRemote: () => assert.fail('Unexpected disconnect'),
    delay: async () => {},
  });
  assert.equal(result, true);
  assert.deepEqual(socket.events, [['matchResumed', payload]]);
}

{
  const socket = makeSocket();
  let attempts = 0;
  const payload = { matchId: 'match-1', side: 'p1', state: {} };
  const result = await resumeStandardMatch(socket, {
    resumeLocal: () => null,
    requestRemote: async () => ++attempts === 3 ? { matchId: payload.matchId, payload } : null,
    attachRemote: (s, id) => { s.data.matchId = id; s.events.push(['attach', id]); },
    disconnectRemote: () => assert.fail('Unexpected disconnect'),
    delay: async () => {},
  });
  assert.equal(result, true);
  assert.equal(attempts, 3);
  assert.deepEqual(socket.events, [['attach', 'match-1'], ['join', 'match-1'], ['matchResumed', payload]]);
}

{
  const socket = makeSocket();
  let disconnected = false;
  const result = await resumeStandardMatch(socket, {
    resumeLocal: () => null,
    requestRemote: async () => {
      socket.connected = false;
      return { matchId: 'match-2', payload: { matchId: 'match-2' } };
    },
    attachRemote: (s, id) => { s.data.matchId = id; },
    disconnectRemote: (_s, matchId) => { assert.equal(matchId, 'match-2'); disconnected = true; },
    delay: async () => {},
  });
  assert.equal(result, false);
  assert.equal(disconnected, true);
  assert.deepEqual(socket.events, []);
}

{
  const socket = makeSocket();
  let disconnected = false;
  const result = await resumeStandardMatch(socket, {
    resumeLocal: () => null,
    requestRemote: async () => {
      socket.data.matchId = 'new-match';
      return { matchId: 'old-match', payload: { matchId: 'old-match' } };
    },
    attachRemote: () => assert.fail('Must not replace the new match'),
    disconnectRemote: (_s, id) => { assert.equal(id, 'old-match'); disconnected = true; },
    delay: async () => {},
  });
  assert.equal(result, false);
  assert.equal(disconnected, true);
  assert.equal(socket.data.matchId, 'new-match');
}

{
  const socket = makeSocket();
  let attempts = 0;
  const result = await resumeStandardMatch(socket, {
    resumeLocal: () => null,
    requestRemote: async () => { attempts += 1; return null; },
    attachRemote: () => assert.fail('Unexpected attachment'),
    disconnectRemote: () => assert.fail('Unexpected disconnect'),
    delay: async () => { socket.data.matchId = 'new-match'; },
  });
  assert.equal(result, false);
  assert.equal(attempts, 1);
}

console.log('Standard match resume coordination tests passed');

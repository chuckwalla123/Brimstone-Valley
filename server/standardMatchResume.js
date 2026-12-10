const RETRY_DELAY_MS = 400;
const MAX_ATTEMPTS = 6;

export async function resumeStandardMatch(socket, {
  resumeLocal,
  requestRemote,
  attachRemote,
  disconnectRemote,
  delay = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS && socket.connected && !socket.data.matchId; attempt += 1) {
    const local = resumeLocal(socket);
    if (local) {
      socket.emit('matchResumed', local);
      return true;
    }

    const remote = await requestRemote(socket);
    if (remote?.matchId && remote.payload) {
      if (!socket.connected || (socket.data.matchId && socket.data.matchId !== remote.matchId)) {
        disconnectRemote(socket, remote.matchId);
        return false;
      }
      attachRemote(socket, remote.matchId);
      if (!socket.connected) {
        disconnectRemote(socket, remote.matchId);
        return false;
      }
      await socket.join(remote.matchId);
      if (!socket.connected) {
        disconnectRemote(socket, remote.matchId);
        return false;
      }
      socket.emit('matchResumed', remote.payload);
      return true;
    }
    if (attempt + 1 < MAX_ATTEMPTS && socket.connected) await delay(RETRY_DELAY_MS);
  }
  return false;
}

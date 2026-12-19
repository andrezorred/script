// Offscreen document: plays alert sounds (service workers have no audio).

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action !== 'playSound') return;
  const volume = msg.volume === undefined ? 70 : msg.volume;
  const count = msg.count || 1;
  if (msg.customUrl) playCustomSound(msg.customUrl, count, volume);
  else playBeep(count, volume);
});

function playCustomSound(url, count, volume) {
  let played = 0;
  const audio = new Audio(url);
  audio.volume = Math.min(1, Math.max(0, volume / 100));
  audio.addEventListener('ended', () => {
    if (++played < count) audio.play().catch(() => playBeep(1, volume));
  });
  audio.play().catch(() => playBeep(count, volume));
}

function playBeep(count, volume) {
  const ctx = new AudioContext();
  const peak = Math.min(1, Math.max(0, volume / 100));
  for (let i = 0; i < count; i++) {
    const t = ctx.currentTime + i * 0.3;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t);
    gain.gain.setValueAtTime(0.001, t);
    gain.gain.linearRampToValueAtTime(peak, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
    osc.start(t);
    osc.stop(t + 0.25);
  }
}

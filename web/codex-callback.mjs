const callbackUrl = location.href;
const status = document.getElementById('callbackStatus');
const copy = document.getElementById('copyCallback');

// Remove the authorization code before any further navigation.
history.replaceState(null, '', location.pathname);

if (!new URL(callbackUrl).searchParams.has('state')) {
  status.textContent = 'Mulai login dari Chat AI Solver.me.';
} else {
  try {
    const response = await fetch('/api/chat/codex/complete', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callbackUrl }),
    });
    const payload = await response.json();
    if (response.ok && payload.connected) {
      location.replace('/chat');
    } else {
      const { message, code, httpStatus } = payload.error ?? {};
      status.textContent = [message || 'Login Codex belum berhasil.', code, httpStatus && 'HTTP ' + httpStatus]
        .filter(Boolean).join(' · ');
      copy.hidden = ![401, 503].includes(response.status);
    }
  } catch {
    status.textContent = 'Server belum bisa dihubungi. Coba tempel URL di tab Solver.me yang memulai login.';
    copy.hidden = false;
  }
}

copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(callbackUrl);
    status.textContent = 'URL disalin. Tempel di dialog Hubungkan Codex.';
  } catch {
    status.textContent = 'Clipboard tidak tersedia. Mulai login dari Chat AI Solver.me.';
  }
});

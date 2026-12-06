
const button = document.querySelector('.theme-toggle');
let light = false;
try { light = localStorage.getItem('solver-theme') === 'light'; } catch { /* Private browsing can disable storage. */ }
function render() {
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  button.setAttribute('aria-pressed', String(light));
}
render();
button.addEventListener('click', () => {
  light = !light;
  try { localStorage.setItem('solver-theme', light ? 'light' : 'dark'); } catch { /* The current tab can still switch theme. */ }
  render();
});

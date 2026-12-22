import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initPlatformI18n } from './platform/i18nPlatform';
import App from './App';
import './index.css';

/** 与 index.html 内联脚本共用：发版切换时资源加载失败只自动刷新一次（20 秒窗口去重）。 */
const CHUNK_RELOAD_KEY = 'jyx3.chunkReloadAt';

function reloadOnceForAssetFailure(): void {
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || 0);
    if (Date.now() - last < 20_000) return;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    // sessionStorage 不可用时也刷新一次
  }
  window.location.reload();
}

// 懒加载 chunk 拿不到（旧哈希已下线 / 网络中断）时 Vite 会发 vite:preloadError；
// 刷新一次就能拿到新入口，而不是把用户留在白屏上。
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  reloadOnceForAssetFailure();
});

async function bootstrap() {
  try {
    await initPlatformI18n();
  } catch (err) {
    console.warn('[i18n] Failed to initialize platform locale, falling back to default:', err);
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

void bootstrap();

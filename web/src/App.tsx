import { lazy, Suspense, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { LibraryPage } from '@/pages/LibraryPage';

const WatchPage = lazy(() => import('@/pages/WatchPage').then(m => ({ default: m.WatchPage })));
const CloudLoginPage = lazy(() => import('@/pages/CloudLoginPage').then(m => ({ default: m.CloudLoginPage })));

function PageFallback() {
  return (
    <div className="cinema-backdrop flex min-h-dvh items-center justify-center">
      <Loader2 className="h-7 w-7 animate-spin text-primary" />
    </div>
  );
}

export function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  if (pathname === '/watch') {
    return (
      <Suspense fallback={<PageFallback />}>
        <WatchPage />
      </Suspense>
    );
  }
  if (pathname === '/quark-login') {
    return (
      <Suspense fallback={<PageFallback />}>
        <CloudLoginPage provider="quark" />
      </Suspense>
    );
  }
  if (pathname === '/baidu-login') {
    return (
      <Suspense fallback={<PageFallback />}>
        <CloudLoginPage provider="baidu" />
      </Suspense>
    );
  }
  return <LibraryPage />;
}

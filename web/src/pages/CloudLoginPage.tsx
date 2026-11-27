import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, CheckCircle2, Cloud, Loader2, LogOut, QrCode, RefreshCw, ShieldCheck } from 'lucide-react';
import { BrandLogo } from '@/components/BrandLogo';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { request } from '@/lib/api';

type CloudProvider = 'quark' | 'baidu';

interface CloudLoginPageProps {
  provider: CloudProvider;
}

type AuthPhase = 'loading' | 'qr' | 'logged-in' | 'logged-out' | 'error';

export function CloudLoginPage({ provider }: CloudLoginPageProps) {
  const providerName = provider === 'quark' ? '夸克' : '百度网盘';
  const [phase, setPhase] = useState<AuthPhase>('loading');
  const [status, setStatus] = useState(`正在连接${providerName}…`);
  const [qrSrc, setQrSrc] = useState<string>('');
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const attemptRef = useRef<string | undefined>(undefined);
  const generationRef = useRef(0);

  const api = useCallback(
    async <T,>(path: string, body?: Record<string, unknown>): Promise<T> =>
      request<T>(
        `/api/${provider}/${path}`,
        body === undefined
          ? undefined
          : {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            },
      ),
    [provider],
  );

  const showError = useCallback((error: unknown) => {
    attemptRef.current = undefined;
    setQrSrc('');
    setPhase('error');
    setStatus(error instanceof Error ? error.message : String(error));
  }, []);

  const markLoggedIn = useCallback(() => {
    attemptRef.current = undefined;
    setQrSrc('');
    setPhase('logged-in');
    setStatus('已登录。会话已加密保存在本机，重启后会自动恢复。回到播放器即可继续播放。');
  }, []);

  const poll = useCallback(
    async (id: string) => {
      if (attemptRef.current !== id) return;
      try {
        const { state } = await api<{ state: string }>('poll', { id });
        if (attemptRef.current !== id) return;
        if (state === 'logged-in') markLoggedIn();
        else if (state === 'waiting') timerRef.current = setTimeout(() => poll(id), 2500);
        else showError(new Error('二维码已失效，请重新生成。'));
      } catch (error) {
        if (attemptRef.current === id) showError(error);
      }
    },
    [api, markLoggedIn, showError],
  );

  const startLogin = useCallback(async () => {
    const current = ++generationRef.current;
    clearTimeout(timerRef.current);
    attemptRef.current = undefined;
    setQrSrc('');
    setPhase('loading');
    setStatus('正在生成二维码…');
    try {
      const { id, qr } = await api<{ id: string; qr: string }>('login', {});
      if (current !== generationRef.current) return;
      attemptRef.current = id;
      setQrSrc(qr);
      setPhase('qr');
      setStatus(`请用手机上的${providerName} App 扫码确认。在手机上观看时，可用电脑或平板显示二维码。`);
      timerRef.current = setTimeout(() => poll(id), 2500);
    } catch (error) {
      if (current === generationRef.current) showError(error);
    }
  }, [api, poll, providerName, showError]);

  const initialize = useCallback(async () => {
    const current = ++generationRef.current;
    clearTimeout(timerRef.current);
    setPhase('loading');
    setStatus(`正在检查${providerName}登录状态…`);
    try {
      const { loggedIn } = await api<{ loggedIn: boolean }>('status');
      if (current !== generationRef.current) return;
      if (loggedIn) markLoggedIn();
      else await startLogin();
    } catch (error) {
      if (current === generationRef.current) showError(error);
    }
  }, [api, markLoggedIn, providerName, showError, startLogin]);

  async function handleLogout() {
    try {
      await api('logout', {});
      attemptRef.current = undefined;
      clearTimeout(timerRef.current);
      setQrSrc('');
      setPhase('logged-out');
      setStatus('已退出本机登录。');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    }
  }

  useEffect(() => {
    document.title = `${providerName}扫码登录 · 放映室`;
    initialize();

    const onPageHide = () => {
      generationRef.current++;
      clearTimeout(timerRef.current);
      attemptRef.current = undefined;
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) initialize();
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      onPageHide();
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [initialize, providerName]);

  return (
    <div className="cinema-backdrop flex min-h-dvh flex-col">
      <header className="mx-auto flex w-full max-w-4xl items-center justify-between px-6 py-5">
        <BrandLogo />
        <Button variant="outline" size="sm" asChild>
          <a href="/">
            <ArrowLeft className="h-4 w-4" />
            返回放映室
          </a>
        </Button>
      </header>

      <main className="mx-auto flex flex-1 w-full max-w-md flex-col items-center justify-center px-5 pb-16">
        <div className="w-full rounded-2xl border border-white/10 bg-card/85 p-7 shadow-2xl shadow-black/70 backdrop-blur-xl">
          <div className="flex flex-col items-center text-center">
            <Badge variant="default" className="mb-3 px-2.5 py-1">
              <Cloud className="h-3.5 w-3.5" />
              {providerName}网盘授权
            </Badge>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">{providerName}扫码登录</h1>
            <p role="status" className="mt-2.5 text-sm leading-relaxed text-muted-foreground">
              {status}
            </p>
          </div>

          <div className="my-7 flex flex-col items-center justify-center">
            {phase === 'loading' && (
              <div className="flex h-60 w-60 flex-col items-center justify-center gap-3 rounded-2xl border border-white/10 bg-white/[0.03]">
                <Loader2 className="h-8 w-8 animate-spin text-primary" />
                <span className="text-xs text-muted-foreground">正在准备二维码…</span>
              </div>
            )}

            {phase === 'qr' && qrSrc && (
              <div className="flex flex-col items-center gap-3">
                <div className="rounded-2xl bg-white p-3.5 shadow-xl shadow-black/50 ring-4 ring-primary/20">
                  <img
                    src={qrSrc}
                    width={220}
                    height={220}
                    alt={`${providerName}登录二维码`}
                    className="block h-[220px] w-[220px] rounded-lg"
                  />
                </div>
                <span className="inline-flex items-center gap-1.5 text-xs text-primary">
                  <QrCode className="h-3.5 w-3.5" />
                  等待手机扫码确认…
                </span>
              </div>
            )}

            {phase === 'logged-in' && (
              <div className="flex h-52 w-full flex-col items-center justify-center gap-3 rounded-2xl border border-emerald-500/25 bg-emerald-500/10 px-6 text-center">
                <CheckCircle2 className="h-12 w-12 text-emerald-400" />
                <div className="text-base font-semibold text-emerald-200">{providerName}账号已连接</div>
                <div className="inline-flex items-center gap-1.5 text-xs text-emerald-300/80">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  会话已加密保存于本机
                </div>
              </div>
            )}

            {(phase === 'error' || phase === 'logged-out') && (
              <div className="flex h-40 w-full flex-col items-center justify-center gap-2 rounded-2xl border border-white/10 bg-white/[0.03] px-6 text-center text-sm text-muted-foreground">
                <QrCode className="h-8 w-8 text-zinc-500" />
                <span>点击下方按钮重新生成二维码</span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-center gap-2.5">
            {(phase === 'qr' || phase === 'error' || phase === 'logged-out') && (
              <Button variant="default" onClick={startLogin}>
                <RefreshCw className="h-4 w-4" />
                重新生成二维码
              </Button>
            )}
            {phase === 'logged-in' && (
              <Button variant="outline" onClick={handleLogout}>
                <LogOut className="h-4 w-4" />
                退出本机登录
              </Button>
            )}
            <Button variant="ghost" asChild>
              <a href="/">返回片库</a>
            </Button>
          </div>
        </div>
      </main>
    </div>
  );
}

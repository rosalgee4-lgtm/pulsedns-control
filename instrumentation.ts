// 面板进程启动后（收到第一个请求时）执行一次。这里不能抛出异常，否则所有页面都会打不开。
export async function register() {
  const { startBackgroundMonitor } = await import('@/lib/background-monitor');
  startBackgroundMonitor();
}

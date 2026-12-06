import { spawn } from "node:child_process";

export function waitForChildExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer;
    const done = (exited) => {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
      resolve(exited);
    };
    const onExit = () => done(true);
    const onError = () => done(false);
    child.once("exit", onExit);
    child.once("error", onError);
    timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
  });
}

/** Kill the entire owned tree, not only the immediate child PID. */
export async function terminateChildTree(child, {
  platform = process.platform,
  spawnImpl = spawn,
  timeoutMs = 5000,
} = {}) {
  if (!child) return true;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  const pid = child.pid;
  try { child.stdin?.destroy(); } catch { /* best-effort teardown */ }
  try { child.stdout?.destroy(); } catch { /* best-effort teardown */ }
  try { child.stderr?.destroy(); } catch { /* best-effort teardown */ }
  if (platform === "win32" && (alreadyExited || !child.pid)) return alreadyExited;

  if (platform === "win32" && pid) {
    const killer = spawnImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      shell: false,
    });
    let taskkillDone = false;
    killer.once("error", () => {
      try { child.kill(); } catch { /* already gone */ }
    });
    killer.once("exit", () => { taskkillDone = true; });
    const exited = await waitForChildExit(child, timeoutMs);
    if (!taskkillDone) {
      try { killer.kill(); } catch { /* best effort */ }
    }
    if (!exited) {
      try { child.kill(); } catch { /* already gone */ }
    }
    return waitForChildExit(child, 1000);
  }

  if (pid && platform !== "win32") {
    try { process.kill(-pid, "SIGTERM"); }
    catch {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
    }
  } else {
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
  }
  const exited = await waitForChildExit(child, timeoutMs);
  // 父进程先退出也必须清理进程组中忽略 SIGTERM 的后代。
  if (pid && platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); }
    catch {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }
  } else {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
  return exited || await waitForChildExit(child, 1000);
}

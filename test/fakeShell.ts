/**
 * A pretend shell for an SSH server in a test (the library's own server side): it answers the
 * app's hello, shell probe and cells. Used by sshExit.test.ts and relayConnect.test.ts.
 */
import { SshChannel, SshExtendedDataType } from '@microsoft/dev-tunnels-ssh';
import { Buffer } from 'buffer';

const HELLO = /^: mdrb-gate-hello (\w+)[ ;][^\n]*\n/;
const PROBE = /^__mdrb_sh=0;[^\n]*__MDRB_(\w+)__[^\n]*\n/;
const CELL = /^__mdrb_f=\$\(mktemp\) && cat > "\$__mdrb_f" <<'__MDRB_EOF_(\w+)'\n([\s\S]*?)__MDRB_EOF_\1\n[\s\S]*?__MDRB_\1__ "\$__mdrb_rc"\n/;

/**
 * A pretend shell on one channel. Cells are lines of `echo TEXT`, `VAR=value`, `echo $VAR`,
 * `false` and `exit N`; state (variables) carries over between cells of the same channel.
 */
export function playShell(ch: SshChannel): void {
  let pending = '';
  const vars = new Map<string, string>();
  const out = (s: string): Promise<void> => ch.send(Buffer.from(s, 'utf8'));
  const marker = async (id: string, value: number): Promise<void> => {
    const line = `\x1e__MDRB_${id}__ ${value}\n`;
    await ch.sendExtendedData(SshExtendedDataType.STDERR, Buffer.from(line, 'utf8'));
    await out(line);
  };
  const runCell = async (id: string, body: string): Promise<void> => {
    let rc = 0;
    for (const line of body.split('\n').filter((l) => l !== '')) {
      const exit = /^exit (\d+)$/.exec(line);
      if (exit) {
        await ch.close(Number(exit[1]));
        return;
      }
      const set = /^(\w+)=(.*)$/.exec(line);
      if (set) vars.set(set[1]!, set[2]!);
      else if (line.startsWith('echo ')) await out(line.slice(5).replace(/\$(\w+)/g, (_, n: string) => vars.get(n) ?? '') + '\n');
      rc = line === 'false' ? 1 : 0;
    }
    await marker(id, rc);
  };
  ch.onDataReceived((data) => {
    pending += Buffer.from(data).toString('utf8');
    ch.adjustWindow(data.length);
    void (async () => {
      for (;;) {
        let m: RegExpExecArray | null;
        if ((m = HELLO.exec(pending))) await marker(m[1]!, 4242);
        else if ((m = PROBE.exec(pending))) await marker(m[1]!, 1); // bash
        else if ((m = CELL.exec(pending))) await runCell(m[1]!, m[2]!);
        else return;
        pending = pending.slice(m[0].length);
      }
    })();
  });
}

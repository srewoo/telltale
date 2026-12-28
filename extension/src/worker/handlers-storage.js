// Telltale — handlers for storage durability (§12).
import * as backup from "../lib/backup.js";

export const storageHandlers = {
  "tt:storageHealth": async () => {
    const latest = await backup.readBackup("latest");
    return { ...(await backup.storageHealth()), eviction: await backup.evictionCheck(Date.now()),
      backup: latest ? { ts: latest.ts, endpoints: latest.signatures?.length || 0, slim: !!latest.slim } : null };
  },
  "tt:makeBackup": () => backup.writeBackup(Date.now()),
  "tt:restoreBackup": async (msg) => {
    const snap = msg.snapshot || await backup.readBackup(msg.which || "latest");
    if (!snap) return { error: "no backup available" };
    return { ok: true, ...(await backup.restore(snap, { overwrite: !!msg.overwrite })) };
  },
  "tt:exportSnapshot": async (msg) => ({ snapshot: await backup.snapshot(Date.now(), !!msg.slim) }),
};

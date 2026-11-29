import { strict as assert } from "node:assert";
import { test } from "node:test";
import { makeHome, loadExtension } from "./_fixture";
import { installVscodeStub } from "./_stub";

makeHome();
installVscodeStub();
const ext = loadExtension();

test("看板快照返回独立副本，读取与修改副本都不改变上一帧", () => {
  const board = { usage: null, wsl: null, sessions: [{ session_id: "synthetic", title: "fixture" }] };
  ext.setLastBoard(board);
  const snapshot = ext.getBoardSnapshot();
  assert.deepEqual(snapshot, board);
  snapshot.sessions[0].title = "changed";
  snapshot.sessions.push({ session_id: "extra", title: "extra" });
  assert.deepEqual(ext.getBoardSnapshot(), board);
});

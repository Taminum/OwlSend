import test from "node:test";
import assert from "node:assert/strict";
import type { WebSocket } from "ws";
import {
  createRoom,
  joinRoom,
  getPeer,
  leaveRoom,
  pairSockets,
  roomCount,
  markTransferComplete,
} from "../src/rooms.ts";

const fakeSocket = () => ({}) as unknown as WebSocket;

test("createRoom moves a socket out of its old room and returns the old peer", () => {
  const a = fakeSocket();
  const b = fakeSocket();
  const first = createRoom(a);
  assert.ok(first);
  assert.equal(joinRoom(first.code, b).ok, true);

  const second = createRoom(a);
  assert.ok(second);
  assert.notEqual(second.code, first.code);
  assert.deepEqual(second.leftPeers, [b]);
  assert.equal(getPeer(a), undefined);
  assert.equal(getPeer(b), undefined);

  // Old room is gone.
  const c = fakeSocket();
  const rejoin = joinRoom(first.code, c);
  assert.equal(rejoin.ok, false);
  if (!rejoin.ok) assert.equal(rejoin.reason, "not-found");
  leaveRoom(a);
  leaveRoom(b);
});

test("joinRoom rejects joining the same room twice and moves across rooms", () => {
  const a = fakeSocket();
  const b = fakeSocket();
  const room1 = createRoom(a);
  const room2 = createRoom(b);
  assert.ok(room1 && room2);

  assert.equal(joinRoom(room1.code, a).ok, false);
  const move = joinRoom(room2.code, a);
  assert.equal(move.ok, true);
  if (move.ok) assert.deepEqual(move.leftPeers, []);
  assert.equal(getPeer(a), b);
  assert.equal(getPeer(b), a);

  // room1 was vacated and destroyed.
  const c = fakeSocket();
  const joinOld = joinRoom(room1.code, c);
  assert.equal(joinOld.ok, false);
  if (!joinOld.ok) assert.equal(joinOld.reason, "not-found");
  leaveRoom(a);
  leaveRoom(b);
});

test("burn-after-read room becomes used after transfer-complete", () => {
  const a = fakeSocket();
  const b = fakeSocket();
  const room = createRoom(a, true);
  assert.ok(room);
  assert.equal(joinRoom(room.code, b).ok, true);
  markTransferComplete(b);
  const c = fakeSocket();
  const result = joinRoom(room.code, c);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "used");
  leaveRoom(a);
  leaveRoom(b);
});

test("pairSockets detaches both sockets from prior rooms and respects maxRooms", () => {
  const a = fakeSocket();
  const b = fakeSocket();
  const c = fakeSocket();
  const d = fakeSocket();
  const roomA = createRoom(a);
  const roomC = createRoom(c);
  assert.ok(roomA && roomC);

  const paired = pairSockets(a, b);
  assert.ok(paired);
  assert.deepEqual(paired.leftPeers, []);
  assert.equal(getPeer(a), b);
  assert.equal(getPeer(b), a);
  leaveRoom(a);
  leaveRoom(b);

  // maxRooms: one existing room (c's), limit 1 -> cannot create a new pair.
  const limited = pairSockets(d, fakeSocket(), 1);
  assert.equal(limited, null);
  leaveRoom(c);
  assert.equal(roomCount(), 0);
});

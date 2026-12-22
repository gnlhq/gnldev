// K-7b B120 — what the K-7a base `eec73f07` (the commit before K-7b on `feat/k7b-on-k7a`) does with each `PARITY` input of
// `shapes.ts`, MEASURED on that commit: a detached worktree of eec73f07, this directory copied in, `node --import tsx
// test/k7b22/measure.ts` from `packages/durable` (in-memory store). `direct`: argsHash / stableStringify result (first 16 hex of
// the digest string's sha-256, or the error name and message) and the user code run, in order. `gate`: a workflow start and a
// resume `{ ok: true }` on `critical` / `workKey`, the resume carrying the input's JSON form (`json`) or a fresh copy (`same`).
import type { Log } from './shapes.js';
export interface BaseDirect { result: string; log: Log }
export interface BaseGate { start: string; resume: string; steps: number; startLog: Log; resumeLog: Log }
export const BASE: Record<string, { direct: { argsHash: BaseDirect; stableStringify: BaseDirect }; gate: Record<string, BaseGate> }> =
{
 "ownMapOwnCall": {
  "direct": {
   "argsHash": {
    "result": "ok 1baf37ae0900ed8c",
    "log": ["map"]},
   "stableStringify": {
    "result": "ok 01530d164d479cf0",
    "log": ["map"]}},
  "gate": {
   "critical/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": []},
   "critical/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": ["map"]},
   "workKey/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": []},
   "workKey/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": ["map"]}}},
 "ownMapProtoCall": {
  "direct": {
   "argsHash": {
    "result": "ok 1baf37ae0900ed8c",
    "log": ["map"]},
   "stableStringify": {
    "result": "ok 01530d164d479cf0",
    "log": ["map"]}},
  "gate": {
   "critical/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": []},
   "critical/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": ["map"]},
   "workKey/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": []},
   "workKey/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": ["map"]}}},
 "mapFnProxy": {
  "direct": {
   "argsHash": {
    "result": "ok 1baf37ae0900ed8c",
    "log": ["mapFn.apply"]},
   "stableStringify": {
    "result": "ok 01530d164d479cf0",
    "log": ["mapFn.apply"]}},
  "gate": {
   "critical/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["mapFn.apply"],
    "resumeLog": []},
   "critical/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["mapFn.apply"],
    "resumeLog": ["mapFn.apply"]},
   "workKey/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["mapFn.apply"],
    "resumeLog": []},
   "workKey/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["mapFn.apply"],
    "resumeLog": ["mapFn.apply"]}}},
 "mapUndefined": {
  "direct": {
   "argsHash": {
    "result": "ERR TypeError: value.map is not a function",
    "log": []},
   "stableStringify": {
    "result": "ERR TypeError: value.map is not a function",
    "log": []}},
  "gate": {
   "critical/json": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "completed",
    "steps": 3,
    "startLog": [],
    "resumeLog": []},
   "critical/same": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "ERR TypeError: value.map is not a function",
    "steps": 0,
    "startLog": [],
    "resumeLog": []},
   "workKey/json": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "completed",
    "steps": 3,
    "startLog": [],
    "resumeLog": []},
   "workKey/same": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "ERR TypeError: value.map is not a function",
    "steps": 0,
    "startLog": [],
    "resumeLog": []}}},
 "map5": {
  "direct": {
   "argsHash": {
    "result": "ERR TypeError: value.map is not a function",
    "log": []},
   "stableStringify": {
    "result": "ERR TypeError: value.map is not a function",
    "log": []}},
  "gate": {
   "critical/json": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "completed",
    "steps": 3,
    "startLog": [],
    "resumeLog": []},
   "critical/same": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "ERR TypeError: value.map is not a function",
    "steps": 0,
    "startLog": [],
    "resumeLog": []},
   "workKey/json": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "completed",
    "steps": 3,
    "startLog": [],
    "resumeLog": []},
   "workKey/same": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "ERR TypeError: value.map is not a function",
    "steps": 0,
    "startLog": [],
    "resumeLog": []}}},
 "nullProtoArray": {
  "direct": {
   "argsHash": {
    "result": "ERR TypeError: value.map is not a function",
    "log": []},
   "stableStringify": {
    "result": "ERR TypeError: value.map is not a function",
    "log": []}},
  "gate": {
   "critical/json": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "completed",
    "steps": 3,
    "startLog": [],
    "resumeLog": []},
   "critical/same": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "ERR TypeError: value.map is not a function",
    "steps": 0,
    "startLog": [],
    "resumeLog": []},
   "workKey/json": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "completed",
    "steps": 3,
    "startLog": [],
    "resumeLog": []},
   "workKey/same": {
    "start": "ERR TypeError: value.map is not a function",
    "resume": "ERR TypeError: value.map is not a function",
    "steps": 0,
    "startLog": [],
    "resumeLog": []}}},
 "nestedOwnMapOwnCall": {
  "direct": {
   "argsHash": {
    "result": "ok 46b0eeecda2f3b3a",
    "log": ["map"]},
   "stableStringify": {
    "result": "ok 37b57461669aba3d",
    "log": ["map"]}},
  "gate": {
   "critical/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": []},
   "critical/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": ["map"]},
   "workKey/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": []},
   "workKey/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["map"],
    "resumeLog": ["map"]}}},
 "proxyArrayAllTraps": {
  "direct": {
   "argsHash": {
    "result": "ok 1baf37ae0900ed8c",
    "log": ["arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.get:toJSON", "arr.get:map", "arr.get:length", "arr.get:constructor", "arr.has:0", "arr.get:0", "arr.has:1", "arr.get:1"]},
   "stableStringify": {
    "result": "ok 01530d164d479cf0",
    "log": ["arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.get:toJSON", "arr.get:map", "arr.get:length", "arr.get:constructor", "arr.has:0", "arr.get:0", "arr.has:1", "arr.get:1"]}},
  "gate": {
   "critical/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.get:toJSON", "arr.get:map", "arr.get:length", "arr.get:constructor", "arr.has:0", "arr.get:0", "arr.has:1", "arr.get:1"],
    "resumeLog": []},
   "critical/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.get:toJSON", "arr.get:map", "arr.get:length", "arr.get:constructor", "arr.has:0", "arr.get:0", "arr.has:1", "arr.get:1"],
    "resumeLog": ["arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.get:toJSON", "arr.get:map", "arr.get:length", "arr.get:constructor", "arr.has:0", "arr.get:0", "arr.has:1", "arr.get:1"]},
   "workKey/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.get:toJSON", "arr.get:map", "arr.get:length", "arr.get:constructor", "arr.has:0", "arr.get:0", "arr.has:1", "arr.get:1"],
    "resumeLog": []},
   "workKey/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.get:toJSON", "arr.get:map", "arr.get:length", "arr.get:constructor", "arr.has:0", "arr.get:0", "arr.has:1", "arr.get:1"],
    "resumeLog": ["arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.getPrototypeOf", "arr.get:toJSON", "arr.get:map", "arr.get:length", "arr.get:constructor", "arr.has:0", "arr.get:0", "arr.has:1", "arr.get:1"]}}},
 "subclassMap": {
  "direct": {
   "argsHash": {
    "result": "ok 1baf37ae0900ed8c",
    "log": ["subMap"]},
   "stableStringify": {
    "result": "ok 01530d164d479cf0",
    "log": ["subMap"]}},
  "gate": {
   "critical/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["subMap"],
    "resumeLog": []},
   "critical/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["subMap"],
    "resumeLog": ["subMap"]},
   "workKey/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["subMap"],
    "resumeLog": []},
   "workKey/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["subMap"],
    "resumeLog": ["subMap"]}}},
 "proxyObjectAllTraps": {
  "direct": {
   "argsHash": {
    "result": "ok 25bb107af938fc8b",
    "log": ["obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.get:toJSON", "obj.ownKeys", "obj.getOwnPropertyDescriptor:a", "obj.getOwnPropertyDescriptor:b", "obj.get:a", "obj.get:b"]},
   "stableStringify": {
    "result": "ok 76281ea6f48ccbe7",
    "log": ["obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.get:toJSON", "obj.ownKeys", "obj.getOwnPropertyDescriptor:a", "obj.getOwnPropertyDescriptor:b", "obj.get:a", "obj.get:b"]}},
  "gate": {
   "critical/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.get:toJSON", "obj.ownKeys", "obj.getOwnPropertyDescriptor:a", "obj.getOwnPropertyDescriptor:b", "obj.get:a", "obj.get:b"],
    "resumeLog": []},
   "critical/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.get:toJSON", "obj.ownKeys", "obj.getOwnPropertyDescriptor:a", "obj.getOwnPropertyDescriptor:b", "obj.get:a", "obj.get:b"],
    "resumeLog": ["obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.get:toJSON", "obj.ownKeys", "obj.getOwnPropertyDescriptor:a", "obj.getOwnPropertyDescriptor:b", "obj.get:a", "obj.get:b"]},
   "workKey/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.get:toJSON", "obj.ownKeys", "obj.getOwnPropertyDescriptor:a", "obj.getOwnPropertyDescriptor:b", "obj.get:a", "obj.get:b"],
    "resumeLog": []},
   "workKey/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": ["obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.get:toJSON", "obj.ownKeys", "obj.getOwnPropertyDescriptor:a", "obj.getOwnPropertyDescriptor:b", "obj.get:a", "obj.get:b"],
    "resumeLog": ["obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.getPrototypeOf", "obj.get:toJSON", "obj.ownKeys", "obj.getOwnPropertyDescriptor:a", "obj.getOwnPropertyDescriptor:b", "obj.get:a", "obj.get:b"]}}},
 "control": {
  "direct": {
   "argsHash": {
    "result": "ok 398a0447834ff078",
    "log": []},
   "stableStringify": {
    "result": "ok a68a0cdb1b9aff8e",
    "log": []}},
  "gate": {
   "critical/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": [],
    "resumeLog": []},
   "critical/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": [],
    "resumeLog": []},
   "workKey/json": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": [],
    "resumeLog": []},
   "workKey/same": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startLog": [],
    "resumeLog": []}}}};

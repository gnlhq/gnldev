// K-7b round 16, B113 — what the K-7a base `eec73f07` does with each input of `observe.ts`, MEASURED on that commit (own detached
// worktree of `impl-018/k7a`, the same `observe.ts` run there; K-7a = main on these inputs per `k7b-dogrulama-9.md`). The digest
// `result` is the first 16 hex of the sha-256 of the digest string, or the error name and message. On the base `critical` and
// `workKey` give the same outcome and counts (`gate`); the raw-id door takes no digest, so it never refuses an input and no hook
// runs (`raw`: outcome only, every count 0).
import type { Counts } from './observe.js';
export interface BaseDirect { result: string; calls: Counts }
export interface BaseGate { start: string; resume: string; steps: number; startCalls: Counts; resumeCalls: Counts }
export const BASE: Record<string, { direct: { argsHash: BaseDirect; stableStringify: BaseDirect }; gate: Record<string, BaseGate>; raw: Record<string, { start: string; resume: string; steps: number }> }> = {
 "tagThrows": {
  "direct": {
   "argsHash": {
    "result": "ok a2c147e8a742fb0a",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok df9177b6bca5f7d9",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "dateToJSONGetterThrows": {
  "direct": {
   "argsHash": {
    "result": "ok 50fbb5242adec751",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 7a1fbefe92a395c8",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "mapToJSONGetterThrows": {
  "direct": {
   "argsHash": {
    "result": "ok e209f03bf75ec0e4",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 1138d0394199a160",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "proxyThrowTag": {
  "direct": {
   "argsHash": {
    "result": "ok b38b0aa4747df422",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 4d81ac681afbda7f",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "revoked": {
  "direct": {
   "argsHash": {
    "result": "ERR TypeError: Cannot perform 'getPrototypeOf' on a proxy that has been revoked",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ERR TypeError: Cannot perform 'getPrototypeOf' on a proxy that has been revoked",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "ERR TypeError: Cannot perform 'getPrototypeOf' on a proxy that has been revoked",
    "resume": "ERR TypeError: Cannot perform 'getPrototypeOf' on a proxy that has been revoked",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "ERR TypeError: Cannot perform 'getPrototypeOf' on a proxy that has been revoked",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "ERR TypeError: Cannot perform 'getPrototypeOf' on a proxy that has been revoked",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "ERR TypeError: Cannot perform 'getPrototypeOf' on a proxy that has been revoked",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "toJSONGetterCount": {
  "direct": {
   "argsHash": {
    "result": "ok ab09bdd79a5e8ef0",
    "calls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 312313914754e3fd",
    "calls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "tagGetterCount": {
  "direct": {
   "argsHash": {
    "result": "ok ab09bdd79a5e8ef0",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 312313914754e3fd",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "dateTagGetterCount": {
  "direct": {
   "argsHash": {
    "result": "ok 50fbb5242adec751",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 7a1fbefe92a395c8",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "dateToJSONGetterCount": {
  "direct": {
   "argsHash": {
    "result": "ok 50fbb5242adec751",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 7a1fbefe92a395c8",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "tagThrowsTop": {
  "direct": {
   "argsHash": {
    "result": "ok 5e2f0f4fdcb4423a",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 015abd7f5cc57a2d",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "tagString": {
  "direct": {
   "argsHash": {
    "result": "ok 5e2f0f4fdcb4423a",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 015abd7f5cc57a2d",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "toJSONGetterThrows": {
  "direct": {
   "argsHash": {
    "result": "ERR Error: tojson-getter",
    "calls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ERR Error: tojson-getter",
    "calls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "ERR Error: tojson-getter",
    "resume": "ERR Error: tojson-getter",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "x/plain": {
    "start": "ERR Error: tojson-getter",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "ERR Error: tojson-getter",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "ERR Error: tojson-getter",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "valGetterThrows": {
  "direct": {
   "argsHash": {
    "result": "ERR Error: val-getter",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    }
   },
   "stableStringify": {
    "result": "ERR Error: val-getter",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "ERR Error: val-getter",
    "resume": "ERR Error: val-getter",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    }
   },
   "x/plain": {
    "start": "ERR Error: val-getter",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "ERR Error: val-getter",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "ERR Error: val-getter",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "proxyThrowToJSON": {
  "direct": {
   "argsHash": {
    "result": "ERR Error: proxy-tojson",
    "calls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ERR Error: proxy-tojson",
    "calls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "ERR Error: proxy-tojson",
    "resume": "ERR Error: proxy-tojson",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "x/plain": {
    "start": "ERR Error: proxy-tojson",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "ERR Error: proxy-tojson",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "ERR Error: proxy-tojson",
    "steps": 0,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "proxyCountAll": {
  "direct": {
   "argsHash": {
    "result": "ok b38b0aa4747df422",
    "calls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 4d81ac681afbda7f",
    "calls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 1,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "proxyDateCountAll": {
  "direct": {
   "argsHash": {
    "result": "ok e6448a9b11a67e63",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok 192b5a816d5a6f06",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "proxyCountGopd": {
  "direct": {
   "argsHash": {
    "result": "ok b38b0aa4747df422",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    }
   },
   "stableStringify": {
    "result": "ok 4d81ac681afbda7f",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 1
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "plain": {
  "direct": {
   "argsHash": {
    "result": "ok b673cd7192cfb6db",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok b1cbb9c0e5bf1376",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 },
 "date": {
  "direct": {
   "argsHash": {
    "result": "ok fd4812945756f09d",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "stableStringify": {
    "result": "ok c9ffb3aef0c2df09",
    "calls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "gate": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3,
    "startCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    },
    "resumeCalls": {
     "tag": 0,
     "toJSON": 0,
     "get": 0
    }
   }
  },
  "raw": {
   "x/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "x/plain": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "plain/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   },
   "none/x": {
    "start": "suspended",
    "resume": "completed",
    "steps": 3
   }
  }
 }
};

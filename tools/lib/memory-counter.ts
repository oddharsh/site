// An in-memory COUNTER namespace for tests: the real Counter class
// (counter/src/counter.ts), and with it the coffee ledger, over a Map per
// instance. Calls to one instance run one at a time, which is what a Durable
// Object gives a handler that awaits only its storage, so a test sees the
// serialization production gives the ledger and no stronger.
//
// cal's suite and the contract suite both use it. tools/lib/sim-world.ts keeps
// its own, because the simulator also schedules and faults each call.
import { Counter } from "../../counter/src/counter.ts";

type Stored = Map<string, unknown>;

function memoryStorage(stored: Stored) {
  return {
    get: async (key: string) => structuredClone(stored.get(key)),
    put: async (key: string, value: unknown) => {
      stored.set(key, structuredClone(value));
    },
    delete: async (key: string) => stored.delete(key),
    list: async ({ prefix }: { prefix: string }) => {
      const found = new Map<string, unknown>();
      for (const [k, v] of stored) if (k.startsWith(prefix)) found.set(k, structuredClone(v));
      return found;
    },
  };
}

export function memoryCounterNamespace() {
  const instances = new Map<string, { counter: Counter; stored: Stored; queue: Promise<unknown> }>();
  const instance = (name: string) => {
    let found = instances.get(name);
    if (!found) {
      const stored: Stored = new Map();
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Counter reads only `state.storage`, and only the methods above; a runtime check can't prove what a constructor will read
      found = { counter: new Counter({ storage: memoryStorage(stored) } as ConstructorParameters<typeof Counter>[0]), stored, queue: Promise.resolve() };
      instances.set(name, found);
    }
    return found;
  };
  return {
    idFromName: (name: string) => name,
    get(name: string) {
      const one = instance(name);
      return {
        fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const run = one.queue.then(() => one.counter.fetch(new Request(input, init)));
          one.queue = run.catch(() => undefined);
          return run;
        },
      };
    },
    /** What an instance holds, for assertions. */
    stored: (name: string) => instance(name).stored,
  };
}

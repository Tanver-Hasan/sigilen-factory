// Durable workflows are on by default (FACTORY_DURABLE_WORKFLOWS=false turns them off). "Ready" means the engine
// actually started; until then (or if it cannot start, e.g. Postgres is down) pipelines run directly, as before.
let ready = false;
export const durableWanted = () => process.env.FACTORY_DURABLE_WORKFLOWS !== "false";
export const durableReady = () => ready;
export const setDurableReady = (value) => {
  ready = Boolean(value);
};

import { sqlite } from "@flue/runtime/node";

// File-backed SQLite WAL database for durable Flue conversations and step.do() recovery.
// Survives process restarts, container recreations, and local workstation reboots.
export default sqlite(process.env.FLUE_DB_PATH || "./.factory/flue.db");

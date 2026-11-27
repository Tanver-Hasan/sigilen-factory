import React from "react";
import { createRoot } from "react-dom/client";
import { installApiAuth } from "./api-auth";
import { App } from "./App";
import "./styles.css";

installApiAuth();

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}


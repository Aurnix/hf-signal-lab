import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./skywave.css";
import { ErrorBoundary } from "./ErrorBoundary";
import { HFBenchHost } from "./hfBench/Host";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <HFBenchHost><App /></HFBenchHost>
    </ErrorBoundary>
  </React.StrictMode>
);

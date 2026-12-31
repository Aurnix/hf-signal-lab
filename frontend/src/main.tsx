import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./skywave.css";

interface ErrState {
  error: Error | null;
  info: string;
}

class ErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrState> {
  state: ErrState = { error: null, info: "" };

  static getDerivedStateFromError(error: Error): Partial<ErrState> {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    this.setState({ error, info: info.componentStack || "" });
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            minHeight: "100vh",
            background: "#0b111b",
            color: "#e2e8f0",
            fontFamily: "monospace",
            padding: 24,
          }}
        >
          <h2 style={{ color: "#f87171", marginBottom: 8 }}>
            SKYWAVE — RENDER FAULT
          </h2>
          <pre style={{ whiteSpace: "pre-wrap", color: "#fbbf24", fontSize: 12 }}>
            {this.state.error.name}: {this.state.error.message}
            {"\n"}
            {this.state.error.stack}
            {"\n"}
            {this.state.info}
          </pre>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              marginTop: 12,
              padding: "6px 14px",
              background: "#1e293b",
              color: "#38bdf8",
              border: "1px solid #38bdf8",
              cursor: "pointer",
            }}
          >
            RELOAD WORKSTATION
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);

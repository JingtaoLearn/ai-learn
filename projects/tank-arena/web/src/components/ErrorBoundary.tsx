import React from "react";

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || "Unexpected rendering error." };
  }

  componentDidCatch(error: Error) {
    console.error("Tank Arena UI error:", error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card-title">
            <span>View Recovered From an Error</span>
            <button
              className="btn btn-primary btn-sm"
              onClick={() => {
                this.setState({ hasError: false, message: "" });
                window.location.href = "/arena";
              }}
            >
              Return to Arena
            </button>
          </div>
          <div className="alert alert-err" style={{ marginBottom: 0 }}>
            {this.state.message}
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

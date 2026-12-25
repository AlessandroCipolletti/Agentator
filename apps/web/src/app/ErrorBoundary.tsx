import { Component, type ErrorInfo, type ReactNode } from "react";
import { CrashPage } from "./ErrorPage";

type Props = { children: ReactNode };
type State = { failed: boolean };

export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Keep Step 04 errors local to the shell. Do not send diagnostics yet.
  }

  render() {
    if (this.state.failed) {
      return <CrashPage onRetry={() => this.setState({ failed: false })} />;
    }
    return this.props.children;
  }
}

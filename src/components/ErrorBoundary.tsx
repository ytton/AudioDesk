import { Component, type ErrorInfo, type ReactNode } from "react";
import { Titlebar } from "@/components/Titlebar";
import { Button } from "@/components/ui/button";
import { reportFault } from "@/lib/faults";

interface Props {
  children: ReactNode;
  variant?: "shell" | "page";
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportFault({
      message: error.message || "界面渲染失败",
      stack: `${error.stack || ""}\n${info.componentStack || ""}`,
      source: "frontend",
      code: "render",
    });
  }

  render() {
    if (!this.state.error) return this.props.children;
    const body = (
      <div className="grid min-h-0 flex-1 place-content-center gap-2 p-6 text-center">
        <p className="font-medium">这部分界面无法继续渲染</p>
        <p className="max-w-md text-[12px] text-muted-foreground">{this.state.error.message}</p>
        <div className="mt-2 flex justify-center gap-2">
          <Button
            variant="outline"
            onClick={() => {
              sessionStorage.removeItem("audiodesk.injectRenderError");
              this.setState({ error: null });
            }}
          >
            尝试恢复
          </Button>
        </div>
      </div>
    );
    if (this.props.variant === "shell") {
      return (
        <div className="flex h-full flex-col">
          <Titlebar />
          {body}
        </div>
      );
    }
    return body;
  }
}

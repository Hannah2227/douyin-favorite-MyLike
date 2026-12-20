import { Component, type ErrorInfo, type ReactNode } from 'react'

interface State {
  message: string
}

/**
 * 兜底错误边界：某条数据形状不对导致渲染异常时，不让 React 把整棵树卸载成空白窗口，
 * 而是显示可读的错误信息和「重新加载界面」按钮（沿用旧快手版 guard.js 的思路）。
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { message: '' }

  static getDerivedStateFromError(error: unknown): State {
    return { message: error instanceof Error ? error.message : String(error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('[MyLike] 界面渲染异常', error, info.componentStack)
  }

  render() {
    if (!this.state.message) return this.props.children
    return (
      <div className="fatal-screen" role="alert">
        <div className="fatal-card">
          <h2>界面遇到了一点问题</h2>
          <p>已经停止本次渲染，本地数据没有受影响。可以先重新加载界面；若仍出现，请记下下面的信息。</p>
          <pre>{this.state.message}</pre>
          <button className="primary" onClick={() => window.location.reload()}>
            重新加载界面
          </button>
        </div>
      </div>
    )
  }
}

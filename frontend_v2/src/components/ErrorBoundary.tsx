'use client';

import React from 'react';
import { AlertTriangle, Copy, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
  copied: boolean;
}

export default class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false, message: '', copied: false };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
      copied: false,
    };
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error('UI render error', error, info.componentStack);
  }

  private handleCopy = (): void => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    const details = `${this.state.message}\n${navigator.userAgent}`;
    void navigator.clipboard
      .writeText(details)
      .then(() => this.setState({ copied: true }))
      .catch(() => {});
  };

  override render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;

    return (
      <main
        role="alert"
        className="flex min-h-screen items-center justify-center bg-slate-50 p-6 text-slate-900"
      >
        <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-7 shadow-xl">
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-50 text-rose-600 ring-1 ring-rose-100">
            <AlertTriangle className="h-6 w-6" />
          </div>
          <h1 className="text-lg font-semibold text-slate-900">
            Đã xảy ra lỗi khi hiển thị trang.
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Something went wrong while rendering this page. Hãy tải lại ứng dụng; nếu lỗi lặp lại,
            kiểm tra tệp <code className="rounded bg-slate-100 px-1 py-0.5 text-xs">frontend.log</code>{' '}
            trong thư mục ứng dụng.
          </p>
          {this.state.message && (
            <pre className="mt-4 max-h-32 overflow-auto whitespace-pre-wrap rounded-xl bg-slate-50 p-3 text-xs text-slate-600 ring-1 ring-slate-200">
              {this.state.message}
            </pre>
          )}
          <div className="mt-5 flex flex-wrap gap-2">
            <Button type="button" onClick={() => window.location.reload()}>
              <RefreshCw className="h-4 w-4" />
              Tải lại
            </Button>
            <Button type="button" variant="outline" onClick={this.handleCopy}>
              <Copy className="h-4 w-4" />
              {this.state.copied ? 'Đã sao chép chi tiết lỗi' : 'Sao chép chi tiết lỗi'}
            </Button>
          </div>
        </div>
      </main>
    );
  }
}

import React from "react";
import type { WebSocketConnectionState } from "../hooks/useWebSocket";

interface ConnectionStatusBannerProps {
  connectionState: WebSocketConnectionState;
}

const ConnectionStatusBanner: React.FC<ConnectionStatusBannerProps> = ({
  connectionState,
}) => {
  const isConnected = connectionState === "connected";
  const message = isConnected
    ? "Live updates connected"
    : connectionState === "reconnecting"
      ? "Reconnecting..."
      : connectionState === "connecting"
        ? "Connecting to live updates..."
        : "Live updates disconnected";

  return (
    <div
      role="status"
      aria-live="polite"
      className={`border-b px-4 lg:px-6 py-2 ${
        isConnected
          ? "bg-emerald-50 border-emerald-200 text-emerald-700"
          : "bg-amber-50 border-amber-200 text-amber-800"
      }`}
    >
      <div className="flex items-center space-x-2 text-sm">
        <div
          className={`w-2 h-2 rounded-full ${
            isConnected
              ? "bg-emerald-500 animate-pulse"
              : "bg-amber-500"
          }`}
        />
        <span>{message}</span>
      </div>
    </div>
  );
};

export default ConnectionStatusBanner;

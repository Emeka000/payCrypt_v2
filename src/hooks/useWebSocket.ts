import { useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import type { WebSocketMessage } from "../types";

export type WebSocketConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

const RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30000;

const messageData = (payload: unknown): Record<string, unknown> => {
  if (typeof payload !== "object" || payload === null) {
    return { value: payload };
  }

  const record = payload as Record<string, unknown>;
  if (typeof record.data === "object" && record.data !== null) {
    return record.data as Record<string, unknown>;
  }
  return record;
};

type ConnectionState = 'disconnected' | 'connecting' | 'connected';

function isWebSocketMessage(value: unknown): value is WebSocketMessage {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.type === 'balance_update' || candidate.type === 'transaction_update' || candidate.type === 'system_alert') &&
    typeof candidate.timestamp === 'string' &&
    !!candidate.data &&
    typeof candidate.data === 'object' &&
    !Array.isArray(candidate.data)
  );
}

export const useWebSocket = (url: string, userId?: string) => {
  const [isConnected, setIsConnected] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [messages, setMessages] = useState<WebSocketMessage[]>([]);
  const socketRef = useRef<Socket | null>(null);

  useEffect(() => {
    if (!userId) {
      setConnectionState("disconnected");
      setIsConnected(false);
      return undefined;
    }

    const token = localStorage.getItem("auth_token");
    setConnectionState("connecting");

    const socket = io(url.replace(/^ws/, "http"), {
      auth: { token, userId },
      transports: ["websocket"],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: RECONNECT_DELAY_MS,
      reconnectionDelayMax: MAX_RECONNECT_DELAY_MS,
      randomizationFactor: 0.5,
    });
    socketRef.current = socket;

    const addMessage = (
      type: WebSocketMessage["type"],
      payload: unknown,
    ) => {
      const message: WebSocketMessage = {
        type,
        data: messageData(payload),
        timestamp:
          typeof payload === "object" &&
          payload !== null &&
          "timestamp" in payload &&
          typeof payload.timestamp === "string"
            ? payload.timestamp
            : new Date().toISOString(),
      };
      setMessages((previous) => [...previous.slice(-9), message]);
    };

    const onConnect = () => {
      setConnectionState("connected");
      setIsConnected(true);
    };
    const onDisconnect = (reason: string) => {
      setConnectionState(
        reason === "io client disconnect" ? "disconnected" : "reconnecting",
      );
      setIsConnected(false);
    };
    const onReconnectAttempt = () => setConnectionState("reconnecting");
    const onConnectError = () => setConnectionState("reconnecting");
    const onTransactionUpdate = (payload: unknown) =>
      addMessage("transaction_update", payload);
    const onBalanceUpdate = (payload: unknown) =>
      addMessage("balance_update", payload);
    const handleMessage = (message: unknown) => {
      if (!isWebSocketMessage(message)) return;
      setMessages((previous) => [...previous.slice(-9), message]);
    };

    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("connect_error", onConnectError);
    socket.io.on("reconnect_attempt", onReconnectAttempt);
    socket.on("transaction:update", onTransactionUpdate);
    socket.on("transaction_update", onTransactionUpdate);
    socket.on("balance_updated", onBalanceUpdate);
    socket.on("balance_update", onBalanceUpdate);
    socket.on("message", handleMessage);
    socket.on("websocket_message", handleMessage);

    return () => {
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("connect_error", onConnectError);
      socket.io.off("reconnect_attempt", onReconnectAttempt);
      socket.off("transaction:update", onTransactionUpdate);
      socket.off("transaction_update", onTransactionUpdate);
      socket.off("balance_updated", onBalanceUpdate);
      socket.off("balance_update", onBalanceUpdate);
      socket.off("message", handleMessage);
      socket.off("websocket_message", handleMessage);
      socket.disconnect();
      if (socketRef.current === socket) {
        socketRef.current = null;
      }
      setConnectionState("disconnected");
      setIsConnected(false);
    };
  }, [url, userId]);

  const sendMessage = (message: unknown) => {
    if (!socketRef.current?.connected) return false;
    socketRef.current.emit('message', message);
    return true;
  };

  return {
    isConnected: connectionState === "connected",
    isReconnecting: connectionState === "reconnecting",
    connectionState,
    messages,
    sendMessage,
    if (!socketRef.current?.connected) return false;
    socketRef.current.emit('message', message);
    return true;
  };
};

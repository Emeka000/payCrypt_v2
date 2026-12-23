import React from "react";
import { act, render, screen } from "@testing-library/react";
import { io } from "socket.io-client";
import { useWebSocket } from "./useWebSocket";
import ConnectionStatusBanner from "../components/ConnectionStatusBanner";

jest.mock("socket.io-client", () => ({ io: jest.fn() }));

type Listener = (...args: unknown[]) => void;

const createMockSocket = () => {
  const listeners = new Map<string, Listener>();
  const managerListeners = new Map<string, Listener>();
  const socket = {
    connected: false,
    on: jest.fn((event: string, listener: Listener) => {
      listeners.set(event, listener);
      return socket;
    }),
    off: jest.fn((event: string) => {
      listeners.delete(event);
      return socket;
    }),
    emit: jest.fn(),
    disconnect: jest.fn(),
    io: {
      on: jest.fn((event: string, listener: Listener) => {
        managerListeners.set(event, listener);
      }),
      off: jest.fn((event: string) => {
        managerListeners.delete(event);
      }),
    },
    fire(event: string, ...args: unknown[]) {
      listeners.get(event)?.(...args);
    },
    fireManager(event: string, ...args: unknown[]) {
      managerListeners.get(event)?.(...args);
    },
  };
  return socket;
};

const mockIo = io as jest.Mock;

describe("useWebSocket reconnect behavior", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.setItem("auth_token", "test-token");
  });

  it("uses exponential reconnect delays and receives events after reconnect", () => {
    const socket = createMockSocket();
    mockIo.mockReturnValue(socket);

    const Probe = () => {
      const { connectionState, messages } = useWebSocket(
        "http://localhost:3000",
        "user-1",
      );
      return (
        <div>
          <span data-testid="connection">{connectionState}</span>
          <span data-testid="messages">{messages.length}</span>
        </div>
      );
    };

    render(<Probe />);

    expect(mockIo).toHaveBeenCalledWith(
      "http://localhost:3000",
      expect.objectContaining({
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 30000,
      }),
    );

    act(() => {
      socket.fire("connect");
      socket.fire("disconnect", "transport close");
      socket.fireManager("reconnect_attempt");
      socket.fire("connect");
      socket.fire("transaction:update", { id: "tx-1" });
      socket.fire("balance_updated", { balance: 42 });
    });

    expect(screen.getByTestId("connection").textContent).toBe("connected");
    expect(screen.getByTestId("messages").textContent).toBe("2");
  });

  it("shows a reconnecting banner while the connection is unavailable", () => {
    render(<ConnectionStatusBanner connectionState="reconnecting" />);

    expect(screen.getByRole("status").textContent).toContain("Reconnecting...");
  });

  it("cleans up the socket and its subscriptions when unmounted", () => {
    const socket = createMockSocket();
    mockIo.mockReturnValue(socket);

    const Probe = () => {
      useWebSocket("http://localhost:3000", "user-1");
      return null;
    };

    const { unmount } = render(<Probe />);
    unmount();

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.off).toHaveBeenCalledWith(
      "transaction:update",
      expect.any(Function),
    );
    expect(socket.off).toHaveBeenCalledWith(
      "balance_updated",
      expect.any(Function),
    );
  });
});

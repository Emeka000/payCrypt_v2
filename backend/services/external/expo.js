import axios from "axios";

const EXPO_PUSH_API = "https://exp.host/--/api/v2/push/send";

export const sendPushNotification = async (deviceToken, title, body) => {
  if (!deviceToken) return;

  const message = {
    to: deviceToken,
    sound: "default",
    title,
    body,
    data: { timestamp: Date.now() },
  };

  try {
    const { data } = await axios.post(EXPO_PUSH_API, message, {
      headers: { "Content-Type": "application/json" },
    });

    // Expo returns HTTP 200 even when delivery fails; the failure is in the ticket.
    const ticket = Array.isArray(data?.data) ? data.data[0] : data?.data;
    if (ticket?.status === "error") {
      console.error(
        "Expo push ticket error:",
        ticket.details?.error || ticket.message,
      );
    }
  } catch (err) {
    console.error("Expo push error:", err.response?.data || err.message);
  }
};

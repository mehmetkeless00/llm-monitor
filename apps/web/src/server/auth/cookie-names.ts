const isHttps = () => process.env.APP_URL?.startsWith("https://") ?? false;
/** `__Host-` pins the cookie to this exact origin; browsers accept it on HTTPS only. */
export const sessionCookie = () => (isHttps() ? "__Host-llm_monitor_session" : "llm_monitor_session");

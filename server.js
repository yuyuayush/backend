const os = require("os");
const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || "0.0.0.0";
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";

const allowedOrigins =
  CORS_ORIGIN === "*"
    ? "*"
    : CORS_ORIGIN.split(",")
        .map((origin) => origin.trim())
        .filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins,
    methods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);
app.use(express.json());

// Request logger so you can watch live traffic in EC2 terminal / `pm2 logs`
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    const durationMs = Date.now() - start;
    const origin = req.headers.origin || "direct/server-to-server";
    console.log(
      `[${new Date().toISOString()}] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${durationMs}ms) | origin=${origin} | ip=${req.ip}`
    );
  });
  next();
});

// In-memory store for testing GET/POST connectivity between EC2 instances
const messages = [
  {
    id: 1,
    author: "Backend Server",
    text: "Hello from the Node.js backend! If you see this, GET requests work.",
    createdAt: new Date().toISOString(),
    handledByHost: os.hostname(),
  },
];
let nextId = 2;

function getPrivateIpv4() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === "IPv4" && !iface.internal) {
        return iface.address;
      }
    }
  }
  return "127.0.0.1";
}

// Safely query EC2 IMDSv2 metadata with a short timeout; returns null when not on EC2
async function getEc2Metadata() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 350);

  try {
    const tokenRes = await fetch("http://169.254.169.254/latest/api/token", {
      method: "PUT",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" },
      signal: controller.signal,
    });

    if (!tokenRes.ok) return null;
    const token = await tokenRes.text();

    const fetchMeta = async (path) => {
      const r = await fetch(`http://169.254.169.254/latest/meta-data/${path}`, {
        headers: { "X-aws-ec2-metadata-token": token },
        signal: controller.signal,
      });
      return r.ok ? r.text() : null;
    };

    const [instanceId, instanceType, availabilityZone, localIpv4] = await Promise.all([
      fetchMeta("instance-id"),
      fetchMeta("instance-type"),
      fetchMeta("placement/availability-zone"),
      fetchMeta("local-ipv4"),
    ]);

    return { instanceId, instanceType, availabilityZone, localIpv4 };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function buildHealthPayload() {
  return {
    status: "ok",
    service: "ec2-learn-backend",
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    hostname: os.hostname(),
    privateIp: getPrivateIpv4(),
    nodeVersion: process.version,
    environment: process.env.NODE_ENV || "development",
  };
}

// Root endpoint
app.get("/", (_req, res) => {
  res.json({
    message: "EC2 Learn Node.js Backend is running",
    endpoints: ["/health", "/api/health", "/api/info", "/api/messages"],
  });
});

// Standard health check endpoints (for ALB target groups, curl, and frontend checks)
app.get("/health", (_req, res) => {
  res.status(200).json(buildHealthPayload());
});

app.get("/api/health", (_req, res) => {
  res.status(200).json(buildHealthPayload());
});

// Detailed server + EC2 metadata endpoint
app.get("/api/info", async (_req, res) => {
  const ec2 = await getEc2Metadata();
  res.json({
    ...buildHealthPayload(),
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    memoryMB: {
      total: Math.round(os.totalmem() / 1024 / 1024),
      free: Math.round(os.freemem() / 1024 / 1024),
    },
    corsOrigin: CORS_ORIGIN,
    ec2: ec2 || { runningOnEc2: false },
  });
});

// Messages endpoints for testing full-stack GET / POST / DELETE
app.get("/api/messages", (_req, res) => {
  res.json({
    count: messages.length,
    hostname: os.hostname(),
    messages,
  });
});

app.post("/api/messages", (req, res) => {
  const { author, text } = req.body || {};
  if (!text || typeof text !== "string" || !text.trim()) {
    return res.status(400).json({ error: "Field 'text' is required." });
  }

  const entry = {
    id: nextId++,
    author: typeof author === "string" && author.trim() ? author.trim() : "Anonymous",
    text: text.trim(),
    createdAt: new Date().toISOString(),
    handledByHost: os.hostname(),
  };

  messages.unshift(entry);
  if (messages.length > 50) {
    messages.pop();
  }

  return res.status(201).json({ message: entry });
});

app.delete("/api/messages", (_req, res) => {
  messages.length = 0;
  res.json({ cleared: true });
});

app.listen(PORT, HOST, () => {
  console.log(`Backend listening on http://${HOST}:${PORT}`);
  console.log(`Health check: http://${HOST}:${PORT}/health`);
  console.log(`CORS_ORIGIN: ${CORS_ORIGIN}`);
});

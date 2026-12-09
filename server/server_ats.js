const path = require("path");
require("dotenv").config({
  path: path.join(__dirname, "/.env"),
});
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("./models/User");
const Device = require("./models/Device");
const net = require("net");
const mongoose = require("mongoose");
const express = require("express");
const bodyParser = require("body-parser");
const { SerialPort } = require("serialport");
const SensorReading = require("./models/SensorReading");
const TestedFan = require("./models/TestedFan");
const thresholds = require("./thresholds");
const fs = require("fs");
const axios = require("axios");
const { spawn } = require("child_process");
const WebSocket = require("ws");

const TestedController = require("./models/TestedController");

const { startImageSimulator } = require("./imageSimulator.js");

startImageSimulator();

const atsRuntime = require("./ATS/atsRuntime");
let activeFanProcess = null;

const logFile = path.join(
  require("os").homedir(),
  "Desktop",
  "server-start.log",
);

fs.appendFileSync(
  path.join(require("os").homedir(), "Desktop", "server-start.log"),
  "server_ats.js started\n",
);

const app = express();
const HTTP_PORT = process.env.HTTP_PORT || 5000;
const TCP_PORT = process.env.TCP_PORT || 4000;
// const connectedDevices = new Map();
// In-memory latest readings cache (global)
let latestReadings = [];
app.use(bodyParser.json());
const cors = require("cors");
const { isDeepStrictEqual } = require("util");
const { runTests } = require("./ATS/atsRunner2");
// const { runTests } = require("./ATS/atsRunner");
const {
  reportWriter,
  generateAllPassedReport,
  generateTestedOkBatchReport,
  generateTestedFansCombinedReport,
} = require("./ATS/reportWriter");
app.use(cors());

// ======= LOGS =======
const FAN = false;

// ======= LOGS =======

process.on("uncaughtException", (err) => {
  fs.appendFileSync(
    path.join(require("os").homedir(), "Desktop", "startup-error.log"),
    "\n=== UNCAUGHT EXCEPTION ===\n" + err.stack + "\n",
  );
});

process.on("unhandledRejection", (err) => {
  fs.appendFileSync(
    path.join(require("os").homedir(), "Desktop", "startup-error.log"),
    "\n=== UNHANDLED REJECTION ===\n" + (err?.stack || err) + "\n",
  );
});

// WebSocket Server
const WS_PORT = process.env.WS_PORT || 8080;
let webSocketListening = false;
let webSocketStartupError = null;
const wss = new WebSocket.Server({ port: WS_PORT });
const wsClients = new Set();
// let pendingDialogResolver = null;  // Resolves when frontend responds to dialog

// WEBSOCKET CONNECTION HANDLING
wss.on("connection", (ws, req) => {
  console.log("🔌 WebSocket client connected from:", req.socket.remoteAddress);
  fs.appendFileSync(logFile, "Websocket connected\n");
  wsClients.add(ws);

  // Send immediate welcome message
  ws.send(
    JSON.stringify({
      type: "CONNECTED",
      message: "WebSocket connected successfully",
      timestamp: getFormattedDateTime(),
      clientsCount: wsClients.size,
    }),
  );

  // Send current connected devices status
  ws.send(
    JSON.stringify({
      type: "DEVICES_STATUS",
      data: {
        connectedDevices: Array.from(atsRuntime.connectedDevices.keys()),
        timestamp: getFormattedDateTime(),
      },
    }),
  );

  // Handle messages from frontend (dialog responses)
  ws.on("message", (data) => {
    try {
      const message = JSON.parse(data);
      console.log("📨 WebSocket message received:", message);

      if (message.type === "DIALOG_RESPONSE") {
        if (typeof message.confirmed === "boolean") {
          console.log(
            `📝 Dialog response: ${message.confirmed ? "OK" : "Cancel"}`,
          );
          atsRuntime.resolveDialog(message.confirmed);
        }
      }
    } catch (err) {
      console.error("Error parsing WebSocket message:", err);
    }
  });

  ws.on("close", () => {
    console.log("🔌 WebSocket client disconnected");
    wsClients.delete(ws);
  });

  ws.on("error", (err) => {
    console.error("WebSocket error:", err);
    wsClients.delete(ws);
  });
});

wss.on("listening", () => {
  webSocketListening = true;
  webSocketStartupError = null;
  console.log(`✅ WebSocket server running on port ${WS_PORT}`);
  fs.appendFileSync(logFile, "Websocket server running\n");
});

wss.on("error", (err) => {
  webSocketListening = false;
  webSocketStartupError = err.message;
  console.error(`WebSocket server failed on port ${WS_PORT}:`, err);
});

// WEBSOCKET BROADCAST FUNCTION
function broadcastToWebClients(reading) {
  const message = JSON.stringify({
    type: "NEW_READING",
    data: reading,
    timestamp: getFormattedDateTime(),
  });

  let successfulSends = 0;
  let failedSends = 0;

  wsClients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      try {
        client.send(message);
        successfulSends++;
      } catch (err) {
        console.error("Failed to send to WebSocket client:", err);
        failedSends++;
        wsClients.delete(client);
      }
    }
  });

  // Log broadcasting stats occasionally
  if (Math.random() < 0.01) {
    // ~1% of the time
    console.log(
      `📊 WebSocket: ${successfulSends} sent, ${failedSends} failed, ${wsClients.size} total clients`,
    );
  }
}

// BROADCAST TEST STATUS/PROGRESS TO WEB CLIENT
function broadcastTestStatus(payload) {
  const message = JSON.stringify(payload);
  wsClients.forEach((client, index) => {
    console.log(
      `   Client ${index + 1}: readyState=${client.readyState}, OPEN=${WebSocket.OPEN}`,
    );

    if (client.readyState === WebSocket.OPEN) {
      try {
        client.send(message);
      } catch (err) {
        console.error(`❌ TEST STATUS SEND FAILED: ${payload?.type}`, err);

        wsClients.delete(client);
      }
    } else {
      console.warn(`⚠️ TEST STATUS NOT SENT: client ${index + 1} is not OPEN`);
    }
  });
}

// BROADCAST PYTHON PROGRAMMING STATUS TO WEB CLIENTS
function broadcastPythonStatus(payload) {
  const message = JSON.stringify({
    type: "PYTHON_STATUS",
    ...payload,
    timestamp: getFormattedDateTime(),
  });

  wsClients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      try {
        client.send(message);
      } catch (err) {
        console.error("Failed to send PYTHON_STATUS:", err);
        wsClients.delete(client);
      }
    }
  });
}

// WebSocket status monitoring
setInterval(() => {
  if (wsClients.size > 0) {
    console.log(`🔌 WebSocket Status: ${wsClients.size} active clients`);
  }
}, 30000); // Every 30 seconds

fs.appendFileSync(logFile, "started backend \n");

// ===================== DEBUG SYSTEM =====================
const debug = {
  enabled: true,
  lastPacketTime: null,
  packetCount: 0,
  errorCount: 0,
  bufferStats: {
    totalBytes: 0,
    discardedBytes: 0,
    malformedPackets: 0,
  },

  log: (message, context = "") => {
    if (!debug.enabled) return;
    const timestamp = getFormattedDateTime();
    console.log(`🔍 [${timestamp}] ${message}`, context ? `| ${context}` : "");
  },

  error: (message, error = null) => {
    const timestamp = getFormattedDateTime();
    console.log(
      `❌ [${timestamp}] ${message}`,
      error ? `| Error: ${error.message}` : "",
    );
    debug.errorCount++;
  },

  stats: () => {
    const now = new Date();
    const uptime = process.uptime();
    const stats = {
      serverTime: getFormattedDateTime(),
      upTime: `${Math.floor(uptime / 60)}m ${Math.floor(uptime % 60)}s`,
      packetReceived: debug.packetCount,
      errors: debug.errorCount,
      lastPacket: debug.lastPacketTime
        ? `${Math.floor((now - debug.lastPacketTime) / 1000)}s ago`
        : "Never",
      bufferStats: debug.bufferStats,
      connectedDevices: atsRuntime.connectedDevices.size,
      latestReadingsCount: latestReadings ? latestReadings.length : 0,
      websocketClients: wsClients.size,
      dateFunction: "getFormattedDateTime() working ✅",
    };
    console.log("📊 DEBUG STATS:", JSON.stringify(stats, null, 2));
    return stats;
  },

  healthCheck: () => {
    const issues = [];

    if (!debug.lastPacketTime) {
      issues.push("No Packets Received yet");
    } else {
      const timeSinceLastPacket = Date.now() - debug.lastPacketTime;
      if (timeSinceLastPacket > 30000) {
        issues.push(`No Packets for ${timeSinceLastPacket / 1000}s`);
      }
    }

    if (debug.errorCount > 10) {
      issues.push("High error count");
    }

    if (debug.bufferStats.malformedPackets > debug.packetCount * 0.5) {
      issues.push("High malformed packet rate");
    }

    return {
      status: issues.length === 0 ? "HEALTHY" : "ISSUES",
      serverTime: getFormattedDateTime(),
      issues: issues,
    };
  },
};

// 🔌 DB connection
mongoose
  .connect(process.env.MONGO_URI)
  .then(() => console.log("MongoDB connected"))
  .catch((err) => console.error("MongoDB connection error:", err.message));

// fs.appendFileSync(logFile, "Mongo connected\n");

// ===================== HTTP API Endpoints (unchanged) =====================
/* When a GET request is made to "/ping", it will attempt to ping the MongoDB database using Mongoose. 
   If the ping is successful, it will respond with "pong". If the ping fails, it will log an error message and
   respond with "MongoDB unreachable" along with a status code of 500. 
*/
app.get("/ping", async (req, res) => {
  try {
    await mongoose.connection.db.admin().ping();
    res.send("pong");
  } catch (e) {
    console.error("⚠️ /ping DB check failed:", e.message);
    res.status(500).send("MongoDB unreachable");
  }
});

// WebSocket test endpoint
app.get("/api/websocket-test", (req, res) => {
  const wsStatus = {
    websocketServer: {
      port: WS_PORT,
      clients: wsClients.size,
      status: webSocketListening ? "RUNNING" : "UNAVAILABLE",
      error: webSocketStartupError,
    },
    httpServer: {
      port: 5000,
      status: "RUNNING",
    },
    tcpServer: {
      port: 4000,
      status: "RUNNING",
    },
    timestamp: getFormattedDateTime(),
  };

  res.json(wsStatus);
});

// ✅ Login route (admin hardcoded via .env)
/* It is checking if the provided username and password in the request body match the admin username and password stored in the
   environment variables. If the credentials match, it generates a JSON Web Token (JWT) with the
   username "admin" and role "admin" and sends it back in the response along with the role "admin". 
*/
app.post("/api/login", async (req, res) => {
  const { username, password } = req.body;

  // Admin login
  if (
    username === process.env.ADMIN_USERNAME &&
    password === process.env.ADMIN_PASSWORD
  ) {
    const token = jwt.sign(
      { username: "admin", role: "admin" },
      process.env.JWT_SECRET,
      { expiresIn: "2h" },
    );
    return res.json({ role: "admin", token });
  }

  // User login from DB
  const user = await User.findOne({ username: username });
  if (!user) return res.status(401).json({ error: "Invalid credentials" });

  const isMatch = await bcrypt.compare(password, user.password);
  if (!isMatch) return res.status(401).json({ error: "Invalid credentials" });

  const token = jwt.sign(
    { username: user.username, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: "2h" },
  );

  res.json({ role: user.role, token }); // ✅ return role and token
});

// ✅ Get registered device metadata
app.get("/api/devices-info", async (req, res) => {
  try {
    const devices = await Device.find();
    const normalizedDevices = devices.map((device) => ({
      ...device._doc,
      mac: String(device.mac).toLowerCase(),
    }));
    res.json(normalizedDevices);
  } catch (err) {
    res.status(500).json({ error: "Error fetching devices" });
  }
});

// ✅ Command endpoint
app.post("/command", (req, res) => {
  try {
    const { mac, command } = req.body;

    if (!mac || !command)
      return res.status(400).json({ message: "mac and command required" });

    // Command must target ONE device
    if (Array.isArray(mac)) {
      return res.status(400).json({
        message: "mac must be a single device MAC/IP, not an array",
      });
    }

    const normalizedMac = String(mac).trim().toLowerCase();
    const device = atsRuntime.connectedDevices.get(normalizedMac);

    if (!device || !device.socket || device.socket.destroyed) {
      // Only delete if this entry really belongs to a dead socket
      if (device?.socket?.destroyed) {
        atsRuntime.connectedDevices.delete(normalizedMac);
      }

      return res.status(404).json({
        message: `Device ${normalizedMac} not connected`,
      });
    }

    const socket = device.socket;

    const buffer = Buffer.from(String(command), "utf-8");

    // const buffer = Buffer.from(command, "utf-8");
    // deviceSocket.write(buffer, (err) => {
    socket.write(buffer, (err) => {
      if (err) {
        console.error(
          `Failed to send command to ${normalizedMac}:`,
          err.message,
        );

        return res
          .status(500)
          .json({ message: `Error sending command to ${normalizedMac}` });
      }

      console.log(`Sent command "${command}" to ${normalizedMac}`);
      res.json({ message: `Command sent to ${normalizedMac}` });
    });
  } catch (err) {
    console.error("❌ /command error:", err);

    return res.status(500).json({
      message: `Command error: ${err.message}`,
    });
  }
});

// ✅ Get connected MACs
app.get("/api/devices", (req, res) => {
  try {
    res.json(
      Array.from(atsRuntime.connectedDevices.keys()).map((m) =>
        String(m).toLowerCase(),
      ),
    );
  } catch (err) {
    res.status(500).json({ error: "Failed to list connected devices" });
  }
});

// ✅ Get last 100 readings
app.get("/api/readings", async (req, res) => {
  try {
    // Return latest in-memory readings (no DB persistence during real-time testing)
    const out = [...latestReadings].slice(-400).reverse();
    res.json(out);
  } catch (error) {
    console.error("Error fetching readings:", error);
    res.status(500).json({ error: "Failed to fetch readings" });
  }
});

// ✅ Get latest reading by MAC
app.get("/api/device/:mac", async (req, res) => {
  try {
    const mac = String(req.params.mac).toLowerCase();
    const latest = [...latestReadings]
      .slice()
      .reverse()
      .find((r) => r.mac === mac);
    if (!latest) return res.status(404).json({ message: "No data found" });
    res.json(latest);
  } catch (err) {
    console.error("Error fetching device data:", err.message);
    res.status(500).json({ error: "Failed to fetch data" });
  }
});

// ✅ Get logs saved in PC
app.post("/api/log-command", (req, res) => {
  console.log("Log API Called");
  const { date, mac, command, status, message } = req.body;

  console.log(date, mac, command, status, message);

  const now = new Date();
  const fileName = `${now.getDate()}_${
    now.getMonth() + 1
  }_${now.getHours()}.out`;
  const logDir = "C:/CommandLogs/out";

  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }

  const filePath = path.join(logDir, fileName);
  const timestamp = now.toLocaleString();
  const logEntry = `[${timestamp}] | MAC:${mac} | ${status}  | COMMAND:"${command}" | MESSAGE:"${message}"\n`;

  res.json({ message: "Log received" });

  fs.appendFile(filePath, logEntry, (err) => {
    if (err) {
      console.error("Failed to save log:", err);
    } else {
      console.log(`✅ Log saved: ${filePath}`);
    }
  });
});

// ✅ Serve snapshot images
app.get("/api/snapshots/:imageName", (req, res) => {
  const imageName = req.params.imageName;

  const rawMac = req.query.mac;
  const macSuffix = rawMac.slice(8).replace(/[. ]/g, "_"); // Gets characters 9-16

  const imagePath = path.join(`C:/snaps/${macSuffix}`, imageName);

  if (!fs.existsSync(imagePath)) {
    return res.status(404).json({ error: "Image not found" });
  }

  res.sendFile(imagePath);
});

// ✅ Get list of available snapshots
app.get("/api/snapshots", (req, res) => {
  const snapshotsOutputDir = "C:/snaps";

  try {
    const rawMac = req.query.mac;

    // Validate MAC address exists
    if (!rawMac) {
      return res.status(400).json({ error: "MAC address is required" });
    }

    const macSuffix = rawMac.slice(8).replace(/[. ]/g, "_"); // Gets characters 9-16 (0-indexed)
    const snapshotsDir = `${snapshotsOutputDir}/${macSuffix}`;

    let files = [];
    try {
      files = fs
        .readdirSync(snapshotsDir)
        .filter((file) => /\.(jpg|jpeg|png|gif)$/i.test(file))
        // Sorting images in descending order based on timestamp in filename
        .sort((a, b) => {
          // Extract YYMMDDHHMMSS format for comparison
          const getKey = (filename) => {
            const match = filename.match(
              /_(\d{2})_(\d{2})_(\d{2})_(\d{2})_(\d{2})_(\d{2})\./,
            );
            return match
              ? match[3] + match[2] + match[1] + match[4] + match[5] + match[6]
              : "0";
          };
          return getKey(b).localeCompare(getKey(a));
        })
        .slice(0, 15); // Get last 15 images
      console.log("snapshots: ", files);
    } catch (dirErr) {
      console.error(
        "Snapshots directory not found or error reading:",
        dirErr.message,
      );
      // Return empty array if directory not found
      files = [];
    }
    res.json(files);
  } catch (err) {
    console.error("Error reading snapshots:", err);
    res.status(500).json({ error: "Failed to read snapshots" });
  }
});

app.get("/api/thresholds", (req, res) => {
  res.json(thresholds);
});

// A run is "completed" only if the user did not stop it.
// (Stopping between test groups leaves no "stopped" entry, so check the flag too.)
function isRunCompleted(results = []) {
  return (
    !atsRuntime.testStopRequested &&
    !results.some((r) => r.status === "stopped")
  );
}

async function persistGeneratedReport(controllerId, report) {
  if (!controllerId) return;

  if (!mongoose.Types.ObjectId.isValid(String(controllerId))) {
    throw new Error("Invalid controller record ID");
  }

  const updatedController = await TestedController.findByIdAndUpdate(
    controllerId,
    {
      $set: {
        reportNo: report.reportNo,
        reportPath: report.filePath,
      },
    },
    {
      new: true,
      runValidators: true,
    },
  );

  if (!updatedController) {
    throw new Error("Controller record not found while saving report number");
  }
}

function getIMoniTestDir(testLevel) {
  if (testLevel === "green-pcb") {
    return path.join(__dirname, "tests/iMoni/green-pcb");
  }

  return path.join(__dirname, "tests/iMoni/full-controller");
}

// ✅ List all available test files (COMMENTED OUT - uncomment if needed in future)
app.get("/api/tests/list", async (req, res) => {
  const testDir = path.join(__dirname, "tests");

  try {
    const files = await fs.promises.readdir(testDir);
    const testFiles = files.filter((file) => {
      const ext = path.extname(file).toLowerCase();
      return [".srv"].includes(ext);
    });

    res.json({
      testDirectory: testDir,
      availableTests: testFiles,
      count: testFiles.length,
      timestamp: getFormattedDateTime(),
    });
  } catch (err) {
    console.error("❌ Error listing tests:", err.message);
    res.status(500).json({ error: `Failed to list tests: ${err.message}` });
  }
});

// ✅ Run a single test file (COMMENTED OUT - uncomment if needed in future)
app.post("/api/tests/run", async (req, res) => {
  console.log("▶️ /api/tests/run endpoint called");

  let {
    mac: selectedMac,
    selectedTests,
    controllerId,
    unitSerialNo,
    cpu = "",
    base = "",
    camera = "",
    psu = "",
    testLevel = "green-pcb",
  } = req.body;

  console.log("Requested test file:", selectedTests);
  console.log("CPU:", cpu);
  console.log("Base:", base);
  console.log("Camera:", camera);
  console.log("PSU:", psu);

  if (!selectedTests || selectedTests.length === 0) {
    return res.status(400).json({ error: "selectedTests is required" });
  }

  console.log("Test File passed: ", selectedTests);

  // Normalize to array
  if (!Array.isArray(selectedTests)) {
    selectedTests = [selectedTests];
  }

  // const testPath = path.join(__dirname, "tests/iMoni", selectedTests);
  // const baseDir = path.join(__dirname, "tests/iMoni");
  console.log("Got test level: ", testLevel);
  const baseDir = getIMoniTestDir(testLevel);

  // // Prevent path traversal
  // if (!path.normalize(testPath).startsWith(baseDir)) {
  //   return res.status(400).json({ error: "Invalid test file path" });
  // }

  // // Check if file exists
  // if (!fs.existsSync(testPath)) {
  //   return res.status(404).json({
  //     error: "Test file not found",
  //     path: testPath,
  //     timestamp: getFormattedDateTime()
  //   });
  // }

  // console.log(`Running test file: ${testPath}`);

  // Validate filenames only
  for (const testFile of selectedTests) {
    const resolvedPath = path.join(baseDir, testFile);
    console.log("Resolved Path: ", resolvedPath);
    if (!resolvedPath.startsWith(baseDir)) {
      return res.status(400).json({ error: "Invalid test file path" });
    }
    if (!fs.existsSync(resolvedPath)) {
      return res
        .status(404)
        .json({ error: `Test file not found: ${testFile}` });
    }
  }

  try {
    console.log("Starting test execution... \nIn runTests function");
    atsRuntime.resetStop();
    const testResult = await runTests({
      testFiles: selectedTests,
      onStatus: broadcastTestStatus,
      testLevel,
      testDir: baseDir,
      mac: selectedMac ? String(selectedMac).toLowerCase() : null,
    });

    console.log("Test execution completed.", testResult);

    // const runResult = {
    //   testResult,
    //   destination: "iMoni",
    //   mac
    // };

    const firstMac =
      Array.from(atsRuntime.connectedDevices.keys())[0] || "unknown-device";

    const report = await reportWriter({
      runResult: testResult,
      destination: "iMoni",
      mac: firstMac,
      deviceId: controllerId,
      unitSerialNo,
      cpu,
      base,
      camera,
      psu,
      runCompleted: isRunCompleted(testResult.results),
      testLevel,
    });

    await persistGeneratedReport(controllerId, report);

    res.json({
      timestamp: getFormattedDateTime(),
      ...testResult,
      runId: report.reportNo,
      reportNo: report.reportNo,
      allPassedEligible: report.allPassedEligible,
    });
  } catch (err) {
    console.error("❌ Error running tests:", err.message, err.stack);
    if (err.code === "ENOENT") {
      return res.status(404).json({ error: "Test file not found" });
    }
    if (err.code === "EISDIR") {
      return res.status(400).json({ error: "Path is a directory" });
    }
    res
      .status(500)
      .json({ error: `Failed to run tests: ${err.message} \n${err.stack}` });
  }
});

// ✅ STOP TEST EXECUTION
app.post("/api/tests/stop", (req, res) => {
  console.log("🛑 /api/tests/stop endpoint called");
  atsRuntime.requestStop();

  if (activeFanProcess && !activeFanProcess.killed) {
    activeFanProcess.kill();
    activeFanProcess = null;
  }

  // Broadcast stop message to all WebSocket clients
  broadcastTestStatus({
    type: "TESTS_STOPPED",
    message: "Tests stopped by user",
    timestamp: getFormattedDateTime(),
  });

  res.json({ success: true, message: "Test stop requested" });
});

// ✅ Run all tests sequentially (one by one)
app.post("/api/tests/run-all", async (req, res) => {
  console.log("📋 /api/tests/run-all endpoint called - ATS Mode");
  atsRuntime.resetStop(); // Reset stop flag when starting new test

  try {
    const {
      mac,
      cpu = "",
      base = "",
      camera = "",
      psu = "",
      unitSerialNo,
      testLevel = "full-controller",
      skipFrontendTests,
      frontendResults,
      duplicateConfirmed = false,
    } = req.body;

    // const testDir = path.join(__dirname, "tests/iMoni");
    const testDir = getIMoniTestDir(testLevel);

    // const summaryLines = [];

    // Create test directory if not exists
    if (!fs.existsSync(testDir)) {
      return res.status(400).json({
        error: "Test folder not found",
        timestamp: getFormattedDateTime(),
      });
    }

    // Create test directory if it doesn't exist
    // if (!fs.existsSync(testDir)) {
    //   res.json({ msg: "Test Folder not found" });
    // }

    // Fetching test files
    const files = await fs.promises.readdir(testDir);

    // Sort files numerically (1_criticalload.srv, 2_nexttest.srv, etc.)
    let testFiles = files
      .filter((file) => path.extname(file).toLowerCase() === ".srv")
      .sort((a, b) => {
        // Extract numbers from filenames for sorting
        const numA = parseInt(a.split("_")[0]) || 0;
        const numB = parseInt(b.split("_")[0]) || 0;
        return numA - numB;
      });

    console.log(`Found ${testFiles.length} test file(s):`, testFiles);

    if (testFiles.length === 0) {
      return res.status(400).json({
        error: "No test files found in test directory",
        timestamp: getFormattedDateTime(),
      });
    }

    // =====================================================
    // TESTED CONTROLLER DUPLICATE CHECK (shared five-field rule)
    // reportNo is generated after the run, so only the supplied
    // serial numbers are checked here. One query, no second pass.
    // =====================================================
    if (!isDuplicateConfirmed(duplicateConfirmed)) {
      const duplicateResult = await findControllerDuplicates({
        unitSerialNo,
        cpu,
        base,
        camera,
      });

      if (duplicateResult.found) {
        return sendDuplicateConflict(
          res,
          duplicateResult,
          "This controller or one of its components has already been tested.",
        );
      }
    }

    // Prepare a single report file for this run
    // const testResultDir = path.join(__dirname, "testResult/iMoni");
    // if (!fs.existsSync(testResultDir)) {
    //   fs.mkdirSync(testResultDir, { recursive: true });
    // }
    const testResult = await runTests({
      testFiles,
      onStatus: broadcastTestStatus,
      testDir,
      testLevel,
      mac: mac ? String(mac).toLowerCase() : null,
    });

    let mergedResults = [];

    if (
      frontendResults &&
      Array.isArray(frontendResults) &&
      frontendResults.length > 0
    ) {
      mergedResults = [...frontendResults, ...(testResult.results || [])];
    } else {
      mergedResults = testResult.results || [];
    }

    // ================= FINAL RESPONSE =================
    const passedCount = mergedResults.filter(
      (r) => r.status === "passed",
    ).length;
    const failedCount = mergedResults.filter(
      (r) => r.status !== "passed",
    ).length;
    const response = {
      timestamp: getFormattedDateTime(),
      summary: {
        total: mergedResults.length,
        passed: passedCount,
        failed: failedCount,
        frontendTests: frontendResults?.length || 0,
        serverTests: testFiles.length,
      },
      results: mergedResults,
    };

    // ================= GENERATE REPORT =================
    const reportMac =
      mac ||
      Array.from(atsRuntime.connectedDevices.keys())[0] ||
      "unknown-device";

    const report = await reportWriter({
      runResult: response,
      destination: "iMoni",
      mac: reportMac,
      unitSerialNo,
      cpu,
      base,
      camera,
      psu,
      runCompleted: isRunCompleted(mergedResults),
      testLevel,
    });

    await persistGeneratedReport(null, report);

    // Identifies this run for the manual All-Passed report request
    response.runId = report.reportNo;
    response.reportNo = report.reportNo;
    response.allPassedEligible = report.allPassedEligible;

    // ================= FINAL WS EVENT =================
    broadcastTestStatus({
      type: "ALL_TESTS_COMPLETED",
      summary: response.summary,
      timestamp: getFormattedDateTime(),
    });
    console.log(
      `📊 ATS Tests completed: ${passedCount} passed, ${failedCount} failed`,
    );
    return res.json(response);
  } catch (err) {
    console.error("❌ Error running all tests:", err.message);
    res.status(500).json({
      error: `Failed to run tests: ${err.message}`,
      timestamp: getFormattedDateTime(),
    });
  }
});

// ✅ MANUAL ALL-PASSED REPORT (only on user click, once per test run)
app.post("/api/tests/generate-all-passed", async (req, res) => {
  const { runId } = req.body || {};

  if (!runId) {
    return res.status(400).json({ success: false, error: "runId is required" });
  }

  try {
    const result = await generateAllPassedReport(String(runId));
    return res.json({
      success: true,
      ...result,
      timestamp: getFormattedDateTime(),
    });
  } catch (err) {
    console.error("❌ All-Passed report failed:", err.message);
    const status =
      err.code === "RUN_NOT_FOUND"
        ? 404
        : err.code === "RUN_NOT_ELIGIBLE"
          ? 409
          : 500;
    return res
      .status(status)
      .json({ success: false, code: err.code, error: err.message });
  }
});

app.get("/api/serial-ports", async (req, res) => {
  try {
    const ports = await SerialPort.list();
    return res.json({
      ports: ports.map(({ path: portPath, manufacturer }) => ({
        path: portPath,
        manufacturer: manufacturer || "",
      })),
    });
  } catch (err) {
    console.error("❌ Failed to enumerate serial ports:", err.message);
    return res.status(500).json({
      error: `Failed to enumerate serial ports: ${err.message}`,
    });
  }
});

app.post("/api/tests/fan-test", async (req, res) => {
  console.log("/api/tests/fan-test API called");

  // RESETING STOP TEST FLAG
  atsRuntime.resetStop();

  try {
    const { controllerId, testedBy } = req.body;
    const fanCommand = String(req.body.command || "").trim().toUpperCase();
    const allowedFanCommands = ["START", "TEST_1", "TEST_2", "TEST_3", "TEST_4", "TEST_5", "TEST_6"];

    if (!allowedFanCommands.includes(fanCommand)) {
      return res.status(400).json({
        success: false,
        error: "Invalid fan command",
      });
    }

    if (!controllerId || !String(controllerId).trim()) {
      return res.status(400).json({
        success: false,
        error: "Controller number is required",
      });
    }

    const listenerPath = path.join(__dirname, "Testing", "espFanListener.js");

    if (!fs.existsSync(listenerPath)) {
      return res.status(500).json({
        success: false,
        error: `ESP fan listener not found: ${listenerPath}`,
      });
    }

    const serialPortPath =
      req.body.comPort || process.env.ESP_FAN_COM_PORT || undefined;
    if (!serialPortPath) {
      return res.status(400).json({
        success: false,
        error: "Select a COM port before starting the fan test",
      });
    }
    const args = [listenerPath, String(controllerId).trim()];
    args.push(String(serialPortPath));
    args.push(fanCommand);

    const fanProcess = spawn("node", args, {
      cwd: __dirname,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    activeFanProcess = fanProcess;

    let result = null;
    let stdout = "";
    let stderr = "";
    let stdoutRemainder = "";
    let stderrRemainder = "";
    const listenerLogs = [];

    const processListenerLine = (line, stream) => {
      const clean = line.trim();
      if (!clean) return;

      const displayLine = stream === "stderr" ? `[stderr] ${clean}` : clean;
      listenerLogs.push(displayLine);
      if (listenerLogs.length > 1000) listenerLogs.shift();

      broadcastTestStatus({
        type: "FAN_TEST_LOG",
        line: displayLine,
        timestamp: getFormattedDateTime(),
      });

      const prefix = "FAN_RESULT_JSON:";
      if (stream === "stdout" && clean.startsWith(prefix)) {
        try {
          result = JSON.parse(clean.slice(prefix.length));
        } catch (error) {
          console.error("Invalid FAN_RESULT_JSON:", error.message);
        }
      }
    };

    fanProcess.stdout.on("data", (data) => {
      const text = data.toString();
      stdout += text;
      console.log(`[fan-listener] ${text}`);

      const lines = (stdoutRemainder + text).split(/\r?\n/);
      stdoutRemainder = lines.pop() || "";
      lines.forEach((line) => processListenerLine(line, "stdout"));
    });

    fanProcess.stderr.on("data", (data) => {
      const text = data.toString();
      stderr += text;
      console.error(`[fan-listener-error] ${text}`);

      const lines = (stderrRemainder + text).split(/\r?\n/);
      stderrRemainder = lines.pop() || "";
      lines.forEach((line) => processListenerLine(line, "stderr"));
    });

    fanProcess.on("error", (error) => {
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          error: `Failed to start ESP fan listener: ${error.message}`,
        });
      }
    });

    fanProcess.on("close", async (code) => {
      console.log(`espFanListener exited with code ${code}`);
      if (activeFanProcess === fanProcess) activeFanProcess = null;
      processListenerLine(stdoutRemainder, "stdout");
      processListenerLine(stderrRemainder, "stderr");

      if (res.headersSent) return;

      let testedFan = null;
      let registryError = null;

      if (result?.success) {
        try {
          if (!result.reportNo || !result.reportPath) {
            throw new Error("Fan listener did not return report details");
          }

          testedFan = await TestedFan.create({
            fanTrayNo: String(controllerId).trim(),
            testedBy: String(testedBy || "ATS Operator").trim(),
            status: result.passed ? "Passed" : "Failed",
            summary: result.summary,
            steps: result.steps || [],
            comPort: String(serialPortPath),
            reportNo: result.reportNo,
            reportPath: result.reportPath,
          });
        } catch (error) {
          registryError = error;
          console.error("❌ Failed to save tested fan record:", error);
        }
      }

      if (result) {
        const registered = Boolean(testedFan);
        res.status(result.success && !registryError ? 200 : 500).json({
          success: result.success && !registryError,
          testCompleted: result.success,
          registered,
          testedFanId: testedFan?._id,
          passed: result.passed,
          summary: result.summary,
          reportPath: result.reportPath,
          reportNo: result.reportNo,
          error:
            registryError
              ? `Report created, but saving the tested fan record failed: ${registryError.message}`
              : result.error,
          logs: listenerLogs,
        });
      } else {
        res.status(code === 0 ? 200 : 500).json({
          success: code === 0,
          error:
            code === 0
              ? "Fan listener exited without a result"
              : `Fan listener exited with code ${code}`,
          stdout,
          stderr,
          logs: listenerLogs,
        });
      }

      broadcastTestStatus({
        type: "FAN_TEST_COMPLETED",
        success: result?.success === true && !registryError,
        passed: result?.passed === true,
        summary: result?.summary,
        reportPath: result?.reportPath,
        error: registryError?.message || result?.error,
        testedFanId: testedFan?._id,
        // mac,
        timestamp: getFormattedDateTime(),
      });
    });
  } catch (err) {
    console.error("❌ Error running all tests:", err.message);
    res.status(500).json({
      error: `Failed to run tests: ${err.message}`,
      timestamp: getFormattedDateTime(),
    });
  }
});

app.get("/api/tested-fans", async (req, res) => {
  try {
    const requestedPage = Number.parseInt(req.query.page, 10);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const page = Number.isInteger(requestedPage) && requestedPage > 0
      ? requestedPage
      : 1;
    const limit = Number.isInteger(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), 100)
      : 20;

    const [records, total] = await Promise.all([
      TestedFan.find()
        .sort({ testedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      TestedFan.countDocuments(),
    ]);

    return res.json({
      success: true,
      records,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("❌ Failed to list tested fans:", error);
    return res.status(500).json({
      success: false,
      error: `Failed to list tested fans: ${error.message}`,
    });
  }
});

app.post("/api/tested-fans/generate-combined-report", async (req, res) => {
  const { fanIds } = req.body || {};

  if (!Array.isArray(fanIds) || fanIds.length === 0) {
    return res.status(400).json({
      success: false,
      error: "fanIds must be a non-empty array",
    });
  }

  if (fanIds.length > 100) {
    return res.status(400).json({
      success: false,
      error: "You can select a maximum of 100 fan records at a time",
    });
  }

  const ids = [...new Set(fanIds.map((id) => String(id).trim()))];
  const invalidIds = ids.filter((id) => !mongoose.Types.ObjectId.isValid(id));

  if (invalidIds.length > 0) {
    return res.status(400).json({
      success: false,
      error: "One or more fan record IDs are invalid",
      invalidIds,
    });
  }

  try {
    const records = await TestedFan.find({ _id: { $in: ids } })
      .select("_id fanTrayNo testedAt status summary steps reportNo")
      .lean();
    const recordsById = new Map(
      records.map((record) => [String(record._id), record]),
    );
    const missingIds = ids.filter((id) => !recordsById.has(id));

    if (missingIds.length > 0) {
      return res.status(404).json({
        success: false,
        error: "One or more selected fan records were not found",
        missingIds,
      });
    }

    const selectedRecords = ids.map((id) => recordsById.get(id));
    const report = await generateTestedFansCombinedReport(selectedRecords);

    return res.json({
      success: true,
      message: `Generated one workbook with ${report.recordCount} fan report(s).`,
      report,
      timestamp: getFormattedDateTime(),
    });
  } catch (error) {
    console.error("❌ Failed to generate combined Tested Fans report:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to generate the combined Tested Fans report",
      details: error.message,
    });
  }
});

// ✅ FAN ASSEMBLY TEST API
app.post("/api/tests/pdu-test", async (req, res) => {
  console.log("/api/tests/pdu-test API called");

  // RESETING STOP TEST FLAG
  atsRuntime.resetStop();

  try {
    const { mac, frontendPDUResults } = req.body;

    console.log("Frontend PDU Results: ", frontendPDUResults);
    console.log("MAC Address: ", mac);

    const testResultDir = path.join(__dirname, "testResult/pdu");
    if (!fs.existsSync(testResultDir)) {
      fs.mkdirSync(testResultDir, { recursive: true });
    }

    const reportMac = mac ? String(mac).replace(/:/g, "-") : "unknown-device";
    const testReportFileName = `${getFormattedDateTime("file")}_${reportMac}.rpt`;
    const testReportFilePath = path.join(testResultDir, testReportFileName);

    // const totalTests = testFiles.length;

    // await fs.promises.writeFile(
    //   testReportFilePath,
    //   `ATS Test Run - ${getFormattedDateTime()}\nDevice: ${reportMac}\nTotal Tests: ${totalTests}\n\n`,
    //   { flag: 'w' }
    // );

    // const results = [];
    let content = `PDU Test Run - ${getFormattedDateTime()}\nDevice: ${reportMac}\n\n`;

    frontendPDUResults.forEach((r) => {
      content += `Step ${r.step}: ${r.passed ? "PASS" : "FAIL"}\n`;
      content += `Message: ${r.message}\n\n`;
    });

    await fs.promises.writeFile(testReportFilePath, content);
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ Error running all tests:", err.message);
    res.status(500).json({
      error: `Failed to run tests: ${err.message}`,
      timestamp: getFormattedDateTime(),
    });
  }
});

// ✅ TEST LIST GET API
app.get("/api/tests/:testType", async (req, res) => {
  try {
    const testType = req.params.testType;
    const testLevel = req.query.testLevel;

    // const testDir = path.join(__dirname, `/tests/${testType}`);
    let testDir;

    if (testType === "iMoni") {
      testDir = getIMoniTestDir(testLevel);
    } else {
      testDir = path.join(__dirname, `/tests/${testType}`);
    }

    // Create test directory if it doesn't exist
    if (!fs.existsSync(testDir)) {
      res.json({ msg: "Test Folder not found" });
    }

    // Fetching test files
    const files = await fs.promises.readdir(testDir);

    let testFiles = files
      .filter((file) => {
        const ext = path.extname(file).toLowerCase();
        return [".srv"].includes(ext);
      })
      .sort((a, b) => {
        // Extract numbers from filenames for sorting
        const numA = parseInt(a.split("_")[0]) || 0;
        const numB = parseInt(b.split("_")[0]) || 0;
        return numA - numB;
      });

    console.log("Files fettched: ", testFiles);
    res.status(200).send(testFiles);
  } catch (err) {
    console.error("Error in Fan Test List API", err);
  }
});

app.post("/run-python", (req, res) => {
  const { cpu, ip } = req.body;
  console.log("CPU:", cpu);
  console.log("IP:", ip);

  // Validate input
  if (cpu === undefined || cpu === null || ip === undefined || ip === null) {
    return res.status(400).json({
      success: false,
      error: "CPU and IP are required",
    });
  }

  // Tell frontend that Python programming has started
  broadcastPythonStatus({
    status: "started",
    stage: "initializing",
    message: `Starting CPU Programming | CPU: ${cpu} | IP: ${ip}`,
  });

  const pythonScript = path.join(__dirname, "Testing", "CPU-Programming.py");

  console.log("🐍 Python script:", pythonScript);

  // Check script exists
  if (!fs.existsSync(pythonScript)) {
    const message = `Python script not found: ${pythonScript}`;

    console.error("❌", message);

    broadcastPythonStatus({
      status: "failed",
      stage: "error",
      message,
    });

    return res.status(404).json({
      success: false,
      error: message,
    });
  }

  let pythonProcess;

  try {
    pythonProcess = spawn(
      "python",
      ["-u", pythonScript, String(cpu), String(ip)],
      {
        cwd: __dirname,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (err) {
    console.error("❌ Failed to spawn Python:", err);

    broadcastPythonStatus({
      status: "failed",
      stage: "error",
      message: `Failed to start Python: ${err.message}`,
    });

    return res.status(500).json({
      success: false,
      error: err.message,
    });
  }

  console.log("Running Python process...");

  let output = "";
  let error = "";

  pythonProcess.stdout.on("data", (data) => {
    const text = data.toString();
    output += text;

    console.log("PYTHON:", text);

    // Send every Python output line to frontend
    broadcastPythonStatus({
      status: "running",
      stage: "python",
      message: text.trim(),
    });
  });

  pythonProcess.stderr.on("data", (data) => {
    const text = data.toString();
    error += text;

    console.error("PYTHON ERROR:", text);

    broadcastPythonStatus({
      status: "warning",
      stage: "python",
      message: text.trim(),
    });
  });

  pythonProcess.on("error", (err) => {
    console.error("❌ Python process error:", err);

    broadcastPythonStatus({
      status: "failed",
      stage: "error",
      message: `Python process error: ${err.message}`,
    });

    // If response has not already been sent
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        error: err.message,
        output,
      });
    }
  });

  pythonProcess.on("close", (code) => {
    console.log("Python process finished. Code:", code);

    if (code === 0) {
      broadcastPythonStatus({
        status: "completed",
        stage: "completed",
        message: "CPU Programming completed successfully.",
      });

      return res.json({
        success: true,
        output,
      });
    }

    broadcastPythonStatus({
      status: "failed",
      stage: "completed",
      message: error.trim() || `CPU Programming failed. Exit code: ${code}`,
    });

    return res.status(500).json({
      success: false,
      error: error.trim() || `Python process exited with code ${code}`,
      output,
    });
  });
});

// =====================================================
// TESTED CONTROLLER - SHARED DUPLICATE DETECTION
// One implementation used by /check, POST, PUT and /api/tests/run-all.
// Duplicate rule: exactly these five fields. controllerIp and psu are
// intentionally NOT duplicate fields.
// =====================================================
const DUPLICATE_FIELDS = ["unitSerialNo", "cpu", "base", "camera", "reportNo"];

// Older imported documents may hold the same value under a legacy name.
// Legacy names are only READ here so such records still count as
// duplicates; they are never written to.
const DUPLICATE_DB_FIELDS = {
  unitSerialNo: ["unitSerialNo", "assemblySrNo"],
  cpu: ["cpu", "cpuSr"],
  base: ["base", "basePcbSr"],
  camera: ["camera", "cameraSr"],
  reportNo: ["reportNo"],
};

const NUMERIC_SERIAL_FIELDS = ["cpu", "base", "camera"];
const DUPLICATE_PLACEHOLDERS = ["-", "—", "n/a", "na"];
const MAX_DUPLICATE_MATCHES = 20;

// Existing schema fields that the frontend may submit (POST and PUT).
const EDITABLE_FIELDS = [
  "controllerIp",
  "unitSerialNo",
  "cpu",
  "base",
  "psu",
  "camera",
  "testedBy",
  "status",
  "remark",
  "testLevel",
  "reportPath",
  "reportNo",
];

function normalizeValue(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

function normalizeIdentifier(value) {
  return normalizeValue(value).toLowerCase();
}

// Blank and placeholder values never count as duplicates.
function normalizeDuplicateValue(value) {
  const normalized = normalizeValue(value);
  if (!normalized) return "";
  return DUPLICATE_PLACEHOLDERS.includes(normalized.toLowerCase())
    ? ""
    : normalized;
}

// Request-only flag. It is never copied into a MongoDB document.
function isDuplicateConfirmed(value) {
  return value === true || value === "true";
}

// Escape special characters for safe exact matching.
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Checks the five duplicate fields against other documents with ONE query.
 * Values are trimmed and matched case-insensitively; stored values are never changed.
 * `excludeId` removes the current record from the check.
 */
async function findControllerDuplicates(values = {}, excludeId = null) {
  const submitted = {};

  for (const field of DUPLICATE_FIELDS) {
    const value = normalizeDuplicateValue(values[field]);
    if (value) submitted[field] = value;
  }

  const result = {
    found: false,
    matchingFields: [],
    duplicates: {},
    conflicts: [],
    matches: [],
  };

  if (Object.keys(submitted).length === 0) return result;

  const conditions = [];

  for (const [field, value] of Object.entries(submitted)) {
    for (const dbField of DUPLICATE_DB_FIELDS[field]) {
      const asNumber = Number(value);

      if (
        NUMERIC_SERIAL_FIELDS.includes(field) &&
        /^\d+$/.test(value) &&
        Number.isSafeInteger(asNumber) &&
        String(asNumber) === value
      ) {
        // Legacy documents may store serials as numbers.
        conditions.push({ [dbField]: { $in: [value, asNumber] } });
      } else {
        conditions.push({
          [dbField]: { $regex: `^${escapeRegex(value)}$`, $options: "i" },
        });
      }
    }
  }

  const filter = { $or: conditions };

  if (excludeId && mongoose.Types.ObjectId.isValid(String(excludeId))) {
    filter._id = { $ne: new mongoose.Types.ObjectId(String(excludeId)) };
  }

  const docs = await TestedController.find(filter)
    .sort({ testedAt: -1 })
    .limit(200)
    .lean();

  const matchedDocs = new Set();

  for (const doc of docs) {
    for (const [field, value] of Object.entries(submitted)) {
      const matchedDbField = DUPLICATE_DB_FIELDS[field].find(
        (dbField) =>
          normalizeIdentifier(doc[dbField]) === normalizeIdentifier(value),
      );

      if (!matchedDbField) continue;

      matchedDocs.add(doc);
      result.conflicts.push({
        field,
        value,
        matchedDbField,
        recordId: String(doc._id),
        sNo: doc.sNo ?? null,
        reportNo: doc.reportNo ?? null,
        unitSerialNo: doc.unitSerialNo ?? doc.assemblySrNo ?? null,
      });

      if (!result.duplicates[field]) {
        result.duplicates[field] = { value, existingId: doc._id };
      }
    }
  }

  result.matchingFields = DUPLICATE_FIELDS.filter(
    (field) => result.duplicates[field],
  );
  result.matches = Array.from(matchedDocs).slice(0, MAX_DUPLICATE_MATCHES);
  result.found = result.matchingFields.length > 0;

  return result;
}

// Distinguishes: no duplicate / duplicate found / duplicate confirmed.
function buildDuplicateSummary(result, confirmed = false) {
  const duplicateStatus = !result.found
    ? "no_duplicate"
    : confirmed
      ? "duplicate_confirmed"
      : "duplicate_found";

  return {
    duplicateStatus,
    duplicateFound: result.found,
    duplicateConfirmed: result.found && confirmed,
    matchingFields: result.matchingFields,
    duplicates: result.duplicates,
    conflicts: result.conflicts,
  };
}

// HTTP 409 used by every endpoint that enforces the duplicate rule.
function sendDuplicateConflict(res, result, lead) {
  return res.status(409).json({
    success: false,
    code: "TESTED_CONTROLLER_DUPLICATE",
    message: `${lead} Already exists: ${result.matchingFields.join(", ")}.`,
    requiresConfirmation: true,
    ...buildDuplicateSummary(result, false),
    matches: result.matches,
  });
}

// =====================================================
// TESTED CONTROLLER - CHECKING CONTROLLER DETAILS FOR DUPLICATE RECORDS
// =====================================================
app.post("/api/tested-controllers/check", async (req, res) => {
  try {
    const body = req.body || {};

    if (
      body.excludeId &&
      !mongoose.Types.ObjectId.isValid(String(body.excludeId))
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid excludeId",
      });
    }

    const confirmed = isDuplicateConfirmed(body.duplicateConfirmed);
    const result = await findControllerDuplicates(body, body.excludeId);

    return res.json({
      success: true,
      exists: result.found,
      ...buildDuplicateSummary(result, confirmed),
      matches: result.matches,
    });
  } catch (error) {
    console.error("Duplicate check error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to check duplicate values",
    });
  }
});

// =====================================================
// TESTED CONTROLLER - ADDING NEW CONTROLLER RECORD
// =====================================================
app.post("/api/tested-controllers", async (req, res) => {
  console.log("POST /api/tested-controllers called");
  try {
    const body = req.body || {};
    const duplicateConfirmed = isDuplicateConfirmed(body.duplicateConfirmed);
    console.log("Duplicate confirmed:", duplicateConfirmed);

    // Whitelist: request-only flags (duplicateConfirmed) are never saved.
    const normalized = {};

    for (const field of EDITABLE_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(body, field)) {
        normalized[field] =
          typeof body[field] === "string" ? body[field].trim() : body[field];
      }
    }

    const requiredFields = [
      "controllerIp",
      "unitSerialNo",
      "cpu",
      "base",
      "psu",
      "camera",
      // "testedBy",
    ];

    console.log("Normalized controller data:", normalized);

    const missingFields = requiredFields.filter(
      (field) => !normalizeValue(normalized[field]),
    );

    if (missingFields.length) {
      return res.status(400).json({
        success: false,
        message: "Required fields are missing",
        missingFields,
      });
    }

    console.log("Checking for duplicates with normalized data:", normalized);

    const duplicateResult = await findControllerDuplicates(normalized);

    if (duplicateResult.found && !duplicateConfirmed) {
      return sendDuplicateConflict(
        res,
        duplicateResult,
        "One or more values already exist.",
      );
    }

    const previousRecord = await TestedController.findOne({
      controllerIp: normalized.controllerIp,
    })
      .sort({ testedAt: -1 })
      .select("_id")
      .lean();

    const record = await TestedController.create({
      ...normalized,
      status: "Tested",
      testedAt: new Date(),
      previousRecordId: previousRecord?._id || null,
    });

    console.log("New controller record created:", record);

    return res.status(201).json({
      success: true,
      message: "Controller registered successfully",
      controller: record,
      ...buildDuplicateSummary(duplicateResult, duplicateConfirmed),
    });
  } catch (error) {
    console.error("Register controller error:", error);

    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: "Invalid controller data",
        errors: Object.values(error.errors || {}).map((e) => e.message),
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to register controller",
    });
  }
});

// =====================================================
// TESTED CONTROLLER - LIST
// =====================================================
app.get("/api/tested-controllers", async (req, res) => {
  try {
    const {
      page: requestedPage = "1",
      limit: requestedLimit = "20",
      search = "",
      searchField = "all",
      status = "all",
      testedBy = "all",
      sortBy: requestedSortBy = "testedAt",
      sortOrder: requestedSortOrder = "desc",
    } = req.query;

    const currentPage = Math.max(1, parseInt(requestedPage, 10) || 1);

    const pageLimit = Math.min(
      100,
      Math.max(1, parseInt(requestedLimit, 10) || 20),
    );

    // Map frontend sort keys to canonical schema fields.
    const sortFieldMap = {
      cpu: "cpu",
      cpuSr: "cpu",
      base: "base",
      basePcbSr: "base",
      camera: "camera",
      cameraSr: "camera",
      testedAt: "testedAt",
    };

    const sortField = sortFieldMap[requestedSortBy] || "testedAt";

    const sortDirection = requestedSortOrder === "asc" ? 1 : -1;

    const numericFields = ["cpu", "base", "camera"];
    const isNumericSort = numericFields.includes(sortField);

    const query = {};

    if (status && status !== "all") {
      query.status = status;
    }

    if (testedBy && testedBy !== "all") {
      query.testedBy = testedBy;
    }

    // Search canonical and legacy field names.
    const searchText = String(search ?? "").trim();

    if (searchText) {
      const escapedSearch = searchText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      const searchRegex = new RegExp(escapedSearch, "i");

      const searchFieldMap = {
        all: [
          "controllerIp",
          "unitSerialNo",
          "cpu",
          "base",
          "psu",
          "camera",
          "deviceIP",
          "assemblySrNo",
          "cpuSr",
          "basePcbSr",
          "cameraSr",
          "psuSrNo",
          "testedBy",
          "status",
          "remark",
          "reportNo",
        ],
        cpu: ["cpu", "cpuSr"],
        base: ["base", "basePcbSr"],
        camera: ["camera", "cameraSr"],
        psu: ["psu", "psuSrNo"],
        assemblyNo: ["unitSerialNo", "assemblySrNo"],
        controllerIp: ["controllerIp", "deviceIP"],
      };

      const selectedFields = searchFieldMap[searchField] || searchFieldMap.all;

      const searchConditions = selectedFields.map((field) => ({
        [field]: searchRegex,
      }));

      // Also match old numeric BSON values in legacy fields.
      if (/^\d+$/.test(searchText)) {
        const numericValue = Number(searchText);

        if (Number.isSafeInteger(numericValue)) {
          const numericFieldMap = {
            all: ["cpuSr", "basePcbSr", "cameraSr"],
            cpu: ["cpuSr"],
            base: ["basePcbSr"],
            camera: ["cameraSr"],
          };

          const numericFieldsToSearch = numericFieldMap[searchField] || [];

          numericFieldsToSearch.forEach((field) => {
            searchConditions.push({
              [field]: numericValue,
            });
          });
        }
      }

      query.$or = searchConditions;
    }

    const skip = (currentPage - 1) * pageLimit;

    // Numeric sort expressions also support legacy documents.
    const numericSortSource = {
      cpu: { $ifNull: ["$cpu", "$cpuSr"] },
      base: { $ifNull: ["$base", "$basePcbSr"] },
      camera: { $ifNull: ["$camera", "$cameraSr"] },
    };

    const pipeline = [
      { $match: query },

      ...(isNumericSort
        ? [
            {
              $addFields: {
                _sortValue: {
                  $convert: {
                    input: numericSortSource[sortField],
                    to: "long",
                    onError: null,
                    onNull: null,
                  },
                },
              },
            },
            {
              $addFields: {
                _sortMissing: {
                  $cond: [{ $eq: ["$_sortValue", null] }, 1, 0],
                },
              },
            },
            {
              $sort: {
                _sortMissing: 1,
                _sortValue: sortDirection,
                _id: 1,
              },
            },
          ]
        : [
            {
              $sort: {
                [sortField]: sortDirection,
                _id: 1,
              },
            },
          ]),

      { $skip: skip },
      { $limit: pageLimit },

      ...(isNumericSort
        ? [
            {
              $project: {
                _sortValue: 0,
                _sortMissing: 0,
              },
            },
          ]
        : []),
    ];

    const [records, total] = await Promise.all([
      TestedController.aggregate(pipeline).collation({
        locale: "en",
        numericOrdering: true,
        strength: 2,
      }),
      TestedController.countDocuments(query),
    ]);

    // Normalize both document formats for the frontend.
    const normalizedRecords = records.map((item) => ({
      ...item,
      controllerIp: item.controllerIp ?? item.deviceIP ?? "",
      unitSerialNo: item.unitSerialNo ?? item.assemblySrNo ?? "",
      cpu: item.cpu ?? item.cpuSr ?? "",
      base: item.base ?? item.basePcbSr ?? "",
      camera: item.camera ?? item.cameraSr ?? "",
      psu: item.psu ?? item.psuSrNo ?? "",
      testedAt: item.testedAt ?? item.dateTested ?? null,
      testedBy: item.testedBy ?? "Imported",
    }));

    console.log("[GET tested-controllers]", {
      search: searchText,
      status,
      testedBy,
      sortField,
      sortDirection,
      page: currentPage,
      returned: normalizedRecords.length,
      total,
    });

    return res.json({
      success: true,
      data: normalizedRecords,
      pagination: {
        page: currentPage,
        limit: pageLimit,
        total,
        totalPages: Math.ceil(total / pageLimit),
      },
    });
  } catch (error) {
    console.error("❌ Failed to load tested controllers:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to load tested controllers",
    });
  }
});

// =====================================================
// TESTED CONTROLLER - UPDATE (EDIT) EXISTING RECORD
// Single implementation of PUT /api/tested-controllers/:id.
// Updates the existing document in place; never creates a new one.
// `duplicateConfirmed` is a request-only flag and is never stored.
// =====================================================
app.put("/api/tested-controllers/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: "Invalid controller record ID",
      });
    }

    const body = req.body || {};
    const duplicateConfirmed = isDuplicateConfirmed(body.duplicateConfirmed);

    const existingRecord = await TestedController.findById(id);

    if (!existingRecord) {
      return res.status(404).json({
        success: false,
        error: "Controller record not found",
      });
    }

    // Only whitelisted schema fields that were actually submitted.
    const updates = {};
    for (const field of EDITABLE_FIELDS) {
      if (
        Object.prototype.hasOwnProperty.call(body, field) &&
        body[field] !== undefined
      ) {
        updates[field] = normalizeValue(body[field]);
      }
    }

    // Final values after the update (submitted value, else existing value).
    const finalValues = {};
    for (const field of EDITABLE_FIELDS) {
      finalValues[field] = Object.prototype.hasOwnProperty.call(updates, field)
        ? updates[field]
        : normalizeValue(existingRecord[field]);
    }

    const requiredFields = [
      "controllerIp",
      "unitSerialNo",
      "cpu",
      "base",
      "psu",
      "camera",
      "testedBy",
    ];

    const missingFields = requiredFields.filter((field) => !finalValues[field]);

    if (missingFields.length > 0) {
      return res.status(400).json({
        success: false,
        error: "Required fields are missing or blank",
        missingFields,
      });
    }

    if (finalValues.status !== "Tested") {
      return res.status(400).json({
        success: false,
        error: 'Status must be "Tested"',
      });
    }

    for (const field of NUMERIC_SERIAL_FIELDS) {
      if (
        !/^\d+$/.test(finalValues[field]) &&
        !/^na$/i.test(finalValues[field])
      ) {
        return res.status(400).json({
          success: false,
          error: `${field} serial number must contain digits only or be NA`,
          field,
        });
      }
    }

    // Duplicate check: submitted values only, five duplicate fields only,
    // excluding this record. One query.
    const duplicateInput = {};
    for (const field of DUPLICATE_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(updates, field)) {
        duplicateInput[field] = updates[field];
      }
    }

    const duplicateResult = await findControllerDuplicates(
      duplicateInput,
      existingRecord._id,
    );

    if (duplicateResult.found && !duplicateConfirmed) {
      return sendDuplicateConflict(
        res,
        duplicateResult,
        "One or more entered values are already registered in another record.",
      );
    }

    // Apply only changed values, so untouched (e.g. legacy) data is not rewritten.
    for (const [field, value] of Object.entries(updates)) {
      if (normalizeValue(existingRecord[field]) !== value) {
        existingRecord[field] = value;
      }
    }

    const updatedRecord = await existingRecord.save();

    return res.status(200).json({
      success: true,
      message: "Controller record updated successfully",
      controller: updatedRecord,
      duplicateOverride: duplicateResult.found && duplicateConfirmed,
      ...buildDuplicateSummary(duplicateResult, duplicateConfirmed),
    });
  } catch (error) {
    console.error("Failed to update tested controller:", error);

    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        error: "Invalid controller data",
        errors: Object.values(error.errors || {}).map((e) => e.message),
      });
    }

    if (error.name === "CastError") {
      return res.status(400).json({
        success: false,
        error: `Invalid value for ${error.path}`,
      });
    }

    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        code: "TESTED_CONTROLLER_DUPLICATE",
        message: "A unique identifier is already registered.",
        duplicateKey: error.keyValue || null,
      });
    }

    return res.status(500).json({
      success: false,
      error: "Failed to update tested controller",
    });
  }
});

// =====================================================
// TESTED CONTROLLER - HISTORY OF THE TESTED CONTROLLER
// =====================================================
app.get("/api/tested-controllers/:id/history", async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        error: "Invalid controller ID",
      });
    }

    const current = await TestedController.findById(id).lean();

    if (!current) {
      return res.status(404).json({
        success: false,
        error: "Tested controller not found",
      });
    }

    const history = [];

    let currentRecord = current;

    while (currentRecord) {
      history.push(currentRecord);

      if (!currentRecord.previousRecordId) {
        break;
      }

      currentRecord = await TestedController.findById(
        currentRecord.previousRecordId,
      ).lean();
    }

    return res.json({
      success: true,
      data: history,
    });
  } catch (error) {
    console.error("❌ Failed to fetch controller history:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to fetch controller history",
    });
  }
});

// =====================================================
// TESTED CONTROLLERS - GENERATE A TESTED-OK BATCH REPORT
// Assembly numbers are read from the selected backend registry records.
// =====================================================
app.post("/api/tested-controllers/generate-all-passed", async (req, res) => {
  const { controllerIds } = req.body || {};

  if (!Array.isArray(controllerIds) || controllerIds.length === 0) {
    return res.status(400).json({
      success: false,
      error: "controllerIds must be a non-empty array",
    });
  }

  // Prevent accidental oversized bulk requests
  if (controllerIds.length > 100) {
    return res.status(400).json({
      success: false,
      error: "You can select a maximum of 100 controllers at a time",
    });
  }

  // Validate and normalize MongoDB IDs
  const ids = [...new Set(controllerIds.map((id) => String(id).trim()))];

  const invalidIds = ids.filter((id) => !mongoose.Types.ObjectId.isValid(id));

  if (invalidIds.length > 0) {
    return res.status(400).json({
      success: false,
      error: "One or more controller IDs are invalid",
      invalidIds,
    });
  }

  try {
    // Fetch only the selected records; accept legacy field names as well.
    const controllers = await TestedController.find({
      _id: { $in: ids },
    })
      .select("_id controllerIp unitSerialNo assemblySrNo assemblyNo")
      .lean();

    const controllersById = new Map(
      controllers.map((controller) => [String(controller._id), controller]),
    );
    const missingIds = ids.filter((id) => !controllersById.has(id));

    if (missingIds.length > 0) {
      return res.status(404).json({
        success: false,
        error: "One or more selected controllers were not found",
        missingIds,
      });
    }

    const selectedControllers = ids.map((id) => controllersById.get(id));
    const assemblyNumbers = selectedControllers.map(
      (controller) =>
        normalizeValue(controller.unitSerialNo) ||
        normalizeValue(controller.assemblySrNo) ||
        normalizeValue(controller.assemblyNo),
    );
    const recordsWithoutAssemblyNumber = selectedControllers
      .filter((_, index) => !assemblyNumbers[index])
      .map((controller) => String(controller._id));

    if (recordsWithoutAssemblyNumber.length > 0) {
      return res.status(400).json({
        success: false,
        error: "Assembly number is missing for one or more selected controllers",
        controllerIds: recordsWithoutAssemblyNumber,
      });
    }

    const report = await generateTestedOkBatchReport(assemblyNumbers);

    return res.json({
      success: true,
      message: `Generated one Tested OK report for ${report.assemblyCount} controller(s).`,
      requested: ids.length,
      report,
      timestamp: getFormattedDateTime(),
    });
  } catch (err) {
    console.error("❌ Tested OK batch report generation failed:", err);

    return res.status(500).json({
      success: false,
      error: "Failed to generate the Tested OK batch report",
      details: err.message,
    });
  }
});

const eMS_LOGS = process.env.eMS_LOGS === "true";
console.log(`[BOOT] eMS_LOGS is`, eMS_LOGS);

const INC_LOGS_CMD = process.env.INC_LOGS_CMD === "true";
const OUT_LOGS_CMD = process.env.OUT_LOGS_CMD === "true";
const ALARM_LOGS_CMD = process.env.ALARM_LOGS_CMD === "true";
const SNAP_CMD = process.env.SNAP_CMD === "true";

const IncLogDir = process.env.INC_LOG_DIR || "C:/CommandLogs/inc";
const outLogDir = process.env.OUT_LOG_DIR || "C:/CommandLogs/out";
const alarmLogDir = process.env.ALARM_LOG_DIR || "C:/CommandLogs/alarm";
const snapshotOutputDir = process.env.SNAP_DIR || "C:/snaps";

function dirCheck(dir, enabled) {
  if (!enabled) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    console.error(`Failed to create dir ${dir}:`, err.message);
  }
}

dirCheck(IncLogDir, INC_LOGS_CMD);
dirCheck(outLogDir, OUT_LOGS_CMD);
dirCheck(alarmLogDir, ALARM_LOGS_CMD);
dirCheck(snapshotOutputDir, SNAP_CMD);

// 📡 TCP Server
const BULK_SAVE_LIMIT = 1000;
let alreadyReplied = 0;

// Device command waiter queue with MAC tracking
// const deviceCommandWaiters = [];

// Track which MAC addresses have pending test waits
// let testWaitingForMAC = null;
// let testStopRequested = false;  // Flag to stop ongoing test

// function setTestWaitForMAC(mac) {
//   testWaitingForMAC = mac;
//   console.log(`🔔 Test now waiting for response from MAC: ${mac}`);
// }

// function clearTestWaitForMAC() {
//   testWaitingForMAC = null;
// }

// function requestTestStop() {
//   testStopRequested = true;
//   clearTestWaitForMAC();
//   // Clear all pending waiters
//   while (deviceCommandWaiters.length > 0) {
//     const waiter = deviceCommandWaiters.shift();
//     waiter({ stopped: true });  // Resolve with stopped flag
//   }
//   console.log('🛑 Test stop requested - all waiters cleared');
// }

// function resetTestStopFlag() {
//   testStopRequested = false;
// }

// Function to get formatted Date and Time
/*
  Pass any string to function to get Date & Time in below format: 
  20_01_26_12_45_52
  Without passing any argument will get below Data & Time format: 
  20/01/26 12:45:52
*/
function getFormattedDateTime(outType = "string") {
  // Pass any string to function if you want output in second way
  const today = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const dd = pad(today.getDate());
  const mm = pad(today.getMonth() + 1);
  const yy = String(today.getFullYear()).slice(-2);
  const HH = pad(today.getHours());
  const MM = pad(today.getMinutes());
  const SS = pad(today.getSeconds());

  if (outType === "string") {
    return `${dd}/${mm}/${yy} ${HH}:${MM}:${SS}`;
  } else {
    return `${dd}_${mm}_${yy}_${HH}_${MM}_${SS}`;
  }
}

function sendX(socket) {
  const msg = `%X000${getFormattedDateTime()}$`;
  console.log(`⬅️ Sending back: ${msg}`);
  const ok = socket.write(msg);
  if (!ok) {
    console.warn("⚠️ Backpressure: socket buffer is full, write queued");
  }
}

const logStreams = {};

// TCP Server
function getLogStream(filePath) {
  if (!logStreams[filePath]) {
    // make sure directory exists
    fs.mkdirSync(path.dirname(filePath), { recursive: true });

    logStreams[filePath] = fs.createWriteStream(filePath, {
      flags: "a", // append mode
    });

    logStreams[filePath].on("error", (err) => {
      console.error("Log stream error:", err.message);
    });
  }

  return logStreams[filePath];
}

function writeLog(filePath, data) {
  const stream = getLogStream(filePath);
  stream.write(data + "\n");
}

const tcpServer = net.createServer((socket) => {
  socket.buffer = Buffer.alloc(0);
  const clientInfo = `${socket.remoteAddress}:${socket.remotePort}`;

  debug.log(`New TCP Connection from`, clientInfo);

  socket.on("data", async (data) => {
    let packetCount = 0;
    const dataStart = Date.now();
    // buffer = Buffer.concat([buffer, data]);
    socket.buffer = Buffer.concat([socket.buffer, data]);
    const PACKET_LEN = 58;

    try {
      // console.packetCount++;
      // debug.lastPacketTime = Date.now();
      // debug.bufferStats.discardedBytes.totalBytes += data.length;

      // console.log(`Raw data received ${data.toString('hex')} with length (${data.length} bytes) from`, clientInfo);
      // fs.appendFileSync(logFile, "Data received\n");

      // console.log(`Raw data hex preview:`, data.toString('hex').substring(0, 100) + '...');

      // buffer = Buffer.concat([buffer, data]);
      // console.log(`Total buffer size: ${buffer.length} bytes`);

      while (socket.buffer.length >= 58) {
        packetCount++;
        // const packet = socket.buffer.slice(0, PACKET_LEN);

        // console.log(`[eMS_LOGS] Parsing packet #${packetCount} in this data event, buffer.length=${buffer.length}`);

        // if (buffer.length < 4) break;

        if (!socket.preambleHandled && socket.buffer.length >= 4) {
          const preamble = socket.buffer.slice(0, 4).toString("ascii");
          if (preamble === "tcp2") {
            socket.buffer = socket.buffer.slice(4);
            socket.preambleHandled = true;
          }
        }

        const header = socket.buffer.slice(0, 8).toString("ascii");

        if (!/^[0-9a-fA-F]{8}$/.test(header)) {
          // corrupted / misaligned packet → resync like MAC server
          socket.buffer = socket.buffer.slice(1);
          continue;
        }

        const ipHexAscii = socket.buffer.slice(0, 8).toString("ascii");

        // Convert hex pairs → decimal
        const ip = ipHexAscii
          .match(/.{2}/g)
          .map((h) => parseInt(h, 16))
          .join(".");

        // Reject obvious garbage IPs
        if (!ip.startsWith("192.168.")) {
          console.warn("🚫 Dropping invalid IP:", ip);
          socket.buffer = socket.buffer.slice(1);
          continue;
        }

        // wait for full packet
        if (socket.buffer.length < 58) break;

        const packet = socket.buffer.slice(0, 58);
        socket.buffer = socket.buffer.slice(58);

        // const ip = `${packet[0]}.${packet[1]}.${packet[2]}.${packet[3]}`;

        //! =============== CODE FOR MAC CHECKING ===============
        // const bufStr = buffer.toString("utf-8");

        // // Search for first valid MAC pattern in buffer string
        // const macPattern = /[0-9]{3}(.[0-9]{3})(.[0-9]{1})(.[0-9]{3})/;
        // const match = bufStr.match(macPattern);

        // if (!match) {
        //   console.warn(
        //     `No IP found in buffer, discarding ${buffer.length} bytes`
        //   );
        //   buffer = Buffer.alloc(0);
        //   break;
        // }

        // const macStartIndex = bufStr.indexOf(match[0]);

        // if (macStartIndex > 0) {
        //   console.warn(`Discarding ${macStartIndex} bytes of junk before MAC`);
        //   buffer = buffer.slice(macStartIndex);
        //   continue;
        // }

        // if (socket.buffer.length < 58) {
        //   // Wait for more data for complete packet
        //   break;

        // Extract one full packet starting at MAC
        // const packet = buffer.slice(0, 58);

        // const macRaw = packet.subarray(0, 17);
        // let macRawStr = macRaw.toString("utf-8");
        // console.log(
        //   `Received MAC: [${macRawStr}], length: ${macRawStr.length}`
        // );

        // Sanitize and verify MAC
        // const sanitizedMac = macRawStr.replace(/[^0-9A-Fa-f:]/g, "");
        // const macRegex = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
        // if (sanitizedMac.length !== 17 || !macRegex.test(sanitizedMac)) {
        //   console.warn(`⚠️ Dropping malformed MAC: INVALID_${Date.now()}`);
        //   buffer = buffer.slice(58);
        //   continue;
        // }
        //! =============== CODE FOR MAC CHECKING ===============
        // const mac = sanitizedMac.toLowerCase();

        // console.log("Extracted IP: ", extractedIP);
        const mac = ip; //! Converting to LowerCase()

        // Check whether this IP was already connected
        const wasAlreadyConnected = atsRuntime.connectedDevices.has(mac);

        const humidity = +packet.readFloatLE(17).toFixed(2);
        const insideTemperature = +packet.readFloatLE(21).toFixed(2);
        const outsideTemperature = +packet.readFloatLE(25).toFixed(2); // "+" converts string to number as toFixed return string

        const lockStatus = packet[29] === 1 ? "OPEN" : "CLOSED";
        const doorStatus = packet[30] === 1 ? "OPEN" : "CLOSED";
        const waterLogging = !!packet[31]; // "!!" -> converts true/false to 1/0
        const waterLeakage = !!packet[32];

        const outputVoltage = +packet.readInt16LE(33).toFixed(2) / 100;
        const hupsDVC = +packet.readInt16LE(35).toFixed(2) / 100;
        const inputVoltage = +packet.readInt16LE(37).toFixed(2) / 100;
        const hupsBatVolt = packet.readInt16LE(39);
        const batteryBackup = +packet.readFloatLE(41).toFixed(2);

        const alarmActive = !!packet[45];

        // 0 -> No alarm | 1 -> Fire | 2 -> Smoke
        const fireAlarm = packet[46];
        const fanLevel1Running = !!packet[47];
        const fanLevel2Running = !!packet[48];
        const fanLevel3Running = !!packet[49];
        const fanLevel4Running = !!packet[50];

        // console.log("Load current: ")
        const padding = packet[51]; // unused
        const fanStatusBits = packet.readUInt16LE(52);

        const pwsFailCount = packet[54]; // Password Failure Count
        const hupsStat = packet[55];
        const hupsRes = packet[56];
        const failMask = packet[57];

        const packetTimestamp = new Date();

        console.log("BAT Volt: ", batteryBackup);
        // console.log("DV Current: ", hupsDVC);

        // Getting HUPS Alarms
        const hupsAlarms = [];
        /* 
            Extracting Individual HUPS Alarms from 'hupsStat' using bitwise operations. 
            Each alarm is represented by a single bit within the 'hupsStat' integer. 
            The loop iterates 8 times (for 8 alarms), extracting each bit and 
            storing the alarm status in the 'hupsAlarms' array.
        */
        for (let i = 0; i < 8; i++) {
          hupsAlarms[i] = (hupsStat >> i) & 0x01;
        }

        // console.log("HUPS Alarms: ", hupsAlarms);
        console.log("Fire alarm:", fireAlarm);

        /*
          Extracting Individual Fan Status from 'fanStatusBits' using bitwise operations. 
          Each fan's status is represented by 2 bits within the 'fanStatusBits' integer. 
          The loop iterates 6 times (for 6 fans), extracting the relevant 2 bits for each fan and 
          storing the status in the 'fanStatus' array.
        */
        const fanStatus = [];
        for (let i = 0; i < 6; i++) {
          fanStatus[i] = (fanStatusBits >> (i * 2)) & 0x03; // 0=off, 1=healthy, 2=faulty
        }

        if (FAN) console.log("Fan Status: ", fanStatus);
        if (FAN)
          console.log(
            fanLevel1Running,
            fanLevel2Running,
            fanLevel3Running,
            fanLevel4Running,
          );

        // console.log("Fan Status: ", fanStatus);

        if (padding === 0x31 && !alreadyReplied) {
          sendX(socket);
          alreadyReplied = 40;
        }

        console.log("Padding: ", padding);
        // ========== CAMERA LOGIC ==========
        if (padding == 0x43) {
          console.log("⚡Camera Function runs ...⚡");

          // ===================== NEW CAMERA LOGIC | DFR CAMERA =====================

          // RESOLVING PATH FOR EXE FILE
          // const exePath = process.env.READIMAGE_EXE_PATH || path.join(__dirname, "ReadImage.exe");
          const now = new Date();
          const timestamp = getFormattedDateTime("filename");
          // console.log(timestamp);
          const snapshotFileName = `image_${timestamp}.jpg`;
          const snapshotOutputDir_MAC = path.join(
            snapshotOutputDir,
            mac.slice(8).replace(/[. ]/g, "_"),
          );
          const outputPath = path.join(snapshotOutputDir_MAC, snapshotFileName);
          const exePath =
            process.env.READIMAGE_EXE_PATH ||
            path.join(__dirname, "ReadImage_recovered_5.exe");

          if (!fs.existsSync(snapshotOutputDir_MAC)) {
            fs.mkdirSync(snapshotOutputDir_MAC, { recursive: true });
          }

          // HANDLING EXE FILE READ TIMEOUT
          const timeoutMs = Number.parseInt(
            process.env.READIMAGE_TIMEOUT_MS || "45000",
            10,
          );

          if (!fs.existsSync(exePath)) {
            throw new Error(`ReadImage executable not found at: ${exePath}`);
          }

          /**
           * Prepare arguments for the executable
           * Default format:
           *   ReadImage.exe <cameraIp> <outputPath>
           *
           * Can be overridden using environment variable:
           *   READIMAGE_ARGS_JSON
           * Example:
           *   ["--ip","{ip}","--out","{out}"]
           */
          let args = [String(ip), String(outputPath)];
          if (process.env.READIMAGE_ARGS_JSON) {
            try {
              const parsed = JSON.parse(process.env.READIMAGE_ARGS_JSON);

              // Ensure it is an array
              if (!Array.isArray(parsed))
                throw new Error("READIMAGE_ARGS_JSON must be a JSON array");

              // Replace placeholders with actual values
              args = parsed.map((a) =>
                String(a)
                  .replaceAll("{ip}", String(ip))
                  .replaceAll("{out}", String(outputPath)),
              );
            } catch (e) {
              throw new Error(`Invalid READIMAGE_ARGS_JSON: ${e.message}`);
            }
          }

          await new Promise((resolve, reject) => {
            const child = spawn(exePath, args, {
              windowsHide: true, // Hide console window on Windows
              stdio: ["ignore", "pipe", "pipe"], // Ignore stdin, capture stdout/stder
            });

            let stderr = "";
            child.stderr.on("data", (d) => {
              stderr += d.toString();
            });

            // Handle spawn errors
            child.on("error", (err) => {
              reject(err);
            });

            // Timeout handling
            const timer = setTimeout(
              () => {
                try {
                  child.kill();
                } catch {
                  /* ignore */
                }
                reject(
                  new Error(
                    `ReadImage timed out after ${timeoutMs}ms (exe=${exePath}, ip=${ip}, out=${outputPath})`,
                  ),
                );
              },
              Number.isFinite(timeoutMs) ? timeoutMs : 45000,
            );

            // Process completion handler
            child.on("close", (code) => {
              clearTimeout(timer);

              // SUCCESS
              if (code === 0) return resolve();
              console.log("Capturing Image");

              // Failure with exit code and optional stderr
              reject(
                new Error(
                  `ReadImage exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`,
                ),
              );
            });
          });

          /**
           * Validate output file
           * - Must exist
           * - Must not be empty
           */
          console.log("Image Check");
          let stat;
          try {
            stat = fs.statSync(outputPath);
          } catch {
            throw new Error(
              `ReadImage completed but output file was not created: ${outputPath}`,
            );
          }

          // Ensure file is valid
          if (!stat.isFile() || stat.size === 0) {
            throw new Error(
              `ReadImage output file is empty or invalid: ${outputPath}`,
            );
          }

          // 🔥 VALIDATE IMAGE
          // const isValid = await validateImage(outputPath);

          // if (!isValid) {
          //   throw new Error("Corrupted image detected by sharp");
          // }

          // const fileCheck = await imageSizeCheck(outputPath);

          // if (fileCheck.fileSize.kb < 50) {
          //     throw new Error("Invalid Image | Size is less than 50kb");
          // }

          // ===================== NEW CAMERA LOGIC | DFR CAMERA =====================
          console.log("⚡Image saved⚡");
        }

        // ===================== Logging Incoming Data from Simulator =====================
        if (INC_LOGS_CMD) {
          const now = new Date();
          const fileName = `${now.getDate()}_${
            now.getMonth() + 1
          }_${now.getHours()}.inc`;

          // const sensorData = {
          //   humidity: humidity,
          //   insideTemperature: insideTemperature,
          //   outsideTemperature: outsideTemperature,
          //   inputVoltage: inputVoltage,
          //   outputVoltage: outputVoltage,
          //   batteryBackup: batteryBackup,
          // };

          const IncLogFilePath = path.join(IncLogDir, fileName);
          const timestamp = now.toLocaleString();
          const IncLogEntry = `[${timestamp}] | MAC:${mac} | Humid=${humidity} | IT=${insideTemperature} | OT=${outsideTemperature} | IV=${inputVoltage} | OV=${outputVoltage} | BB=${batteryBackup}`;

          // File writing happens after response
          // fs.appendFile(IncLogFilePath, IncLogEntry, (err) => {
          //   if (err) {
          //     console.error("Failed to save log:", err);
          //   } else {
          //     if (eMS_LOGS) console.log(`✅ Log saved: ${IncLogFilePath}`);
          //   }
          // });

          writeLog(`${IncLogFilePath}`, IncLogEntry);
        }
        // ===================== Logging Incoming Data from Simulator =====================

        if (alreadyReplied) alreadyReplied--;
        const floats = [
          humidity,
          insideTemperature,
          outsideTemperature,
          outputVoltage,
          inputVoltage,
          batteryBackup,
        ];

        if (floats.some((val) => isNaN(val) || Math.abs(val) > 100000)) {
          console.warn(`⚠️ Skipping packet from ${mac}: bad float value(s)`);
          // buffer = buffer.slice(58);
          // continue;
        }

        if (Math.random() < 0.01) {
          console.log(
            `📡 ${mac} | Temp: ${insideTemperature}°C | Humidity: ${humidity}% | Voltage: ${inputVoltage}V | Fan stat=${fanStatusBits.toString(
              16,
            )}h`,
          );
        }

        // Threshold-based alarms
        const thresholdAlarms = {
          insideTemperatureAlarm:
            insideTemperature > thresholds.insideTemperature.max ||
            insideTemperature < thresholds.insideTemperature.min,
          outsideTemperatureAlarm:
            outsideTemperature > thresholds.outsideTemperature.max ||
            outsideTemperature < thresholds.outsideTemperature.min,
          humidityAlarm:
            humidity > thresholds.humidity.max ||
            humidity < thresholds.humidity.min,
          inputVoltageAlarm:
            inputVoltage > thresholds.inputVoltage.max ||
            inputVoltage < thresholds.inputVoltage.min,
          outputVoltageAlarm:
            outputVoltage > thresholds.outputVoltage.max ||
            outputVoltage < thresholds.outputVoltage.min,
          batteryBackupAlarm: batteryBackup < thresholds.batteryBackup.min,
        };

        console.log("🌀 === ALARMS STARTED === 🌀");

        const activeAlarms = [];

        if (thresholdAlarms.insideTemperatureAlarm) {
          activeAlarms.push(`Inside Temperature: ${insideTemperature}`);
        }
        if (thresholdAlarms.outsideTemperatureAlarm) {
          activeAlarms.push(`Outside Temperature: ${outsideTemperature}`);
        }
        if (thresholdAlarms.humidityAlarm) {
          activeAlarms.push(`Humidity: ${humidity}`);
        }
        if (thresholdAlarms.inputVoltageAlarm) {
          activeAlarms.push(`Input Voltage: ${inputVoltage}`);
        }
        if (thresholdAlarms.outputVoltageAlarm) {
          activeAlarms.push(`Output Voltage: ${outputVoltage}`);
        }
        if (thresholdAlarms.batteryBackupAlarm) {
          activeAlarms.push(`Battery Backup: ${batteryBackup}`);
        }

        if (waterLogging) {
          activeAlarms.push("Water Logging Alarm");
          console.log("Water Logging Alarm");
        }

        if (waterLeakage) {
          activeAlarms.push("Water Leakage Alarm");
          console.log("Water Leakage Alarm");
        }

        if (doorStatus == "OPEN") {
          activeAlarms.push("Door Alarm");
          console.log("Door Alarm");
        }

        if (lockStatus == "OPEN") {
          activeAlarms.push("Lock Alarm");
          console.log("Lock Alarm");
        }

        if (fireAlarm) {
          activeAlarms.push("Fire Alarm");
          console.log("Fire Alarm");
        }

        // Single console output
        if (activeAlarms.length > 0) {
          // const alarmLogDir = "C:/CommandLogs/alarm"

          // if (!fs.existsSync(alarmLogDir)) {
          //   fs.mkdirSync(alarmLogDir, { recursive: true });
          // }

          const now = new Date();
          const timestamp = now.toLocaleString();

          const alarmFileName = `${now.getDate()}_${
            now.getMonth() + 1
          }_${now.getHours()}_Alarm.inc`;

          if (fanStatus.includes(2)) {
            var logAlarm = `[${timestamp}] | MAC: ${mac}| ${activeAlarms} | Fan Status: ${fanStatus}\n`;
          } else {
            var logAlarm = `[${timestamp}] | MAC: ${mac}| ${activeAlarms}\n`;
          }

          const alarmFilePath = path.join(alarmLogDir, alarmFileName);

          // fs.appendFile(alarmFilePath, logAlarm, (err) => {
          //   if (err) {
          //     console.error("Failed to save log:", err);
          //   } else {
          //     if (eMS_LOGS) console.log(`✅ Log saved: ${alarmFilePath}`);
          //   }
          // });

          writeLog(`${alarmFilePath}`, logAlarm);
        }

        socket.deviceId = mac;
        // atsRuntime.connectedDevices.set(mac, socket);
        atsRuntime.connectedDevices.set(mac, {
          mac,
          socket,
          lastSeen: Date.now(),
        });

        // Notify frontend only when this is a NEW device connection
        if (!wasAlreadyConnected) {
          console.log(`🟢 New device connected: ${mac}`);

          broadcastTestStatus({
            type: "DEVICE_CONNECTED",
            mac,
            timestamp: getFormattedDateTime(),
          });
        }

        // Build a lightweight reading object and broadcast to web clients
        const reading = {
          mac,
          humidity,
          insideTemperature,
          outsideTemperature,
          lockStatus,
          doorStatus,
          waterLogging,
          waterLeakage,
          outputVoltage,
          hupsDVC,
          inputVoltage,
          hupsBatVolt,
          batteryBackup,
          alarmActive,
          fireAlarm,
          fanGroupStatus: [
            fanLevel1Running,
            fanLevel2Running,
            fanLevel3Running,
            fanLevel4Running,
          ],
          fanLevel1Running,
          fanLevel2Running,
          fanLevel3Running,
          fanLevel4Running,
          pwsFailCount,
          fan1Status: fanStatus[0],
          fan2Status: fanStatus[1],
          fan3Status: fanStatus[2],
          fan4Status: fanStatus[3],
          fan5Status: fanStatus[4],
          fan6Status: fanStatus[5],
          mainStatus: hupsAlarms[0],
          rectStatus: hupsAlarms[1],
          inveStatus: hupsAlarms[2],
          overStatus: hupsAlarms[3],
          mptStatus: hupsAlarms[4],
          mosfStatus: hupsAlarms[5],
          hupsRes,
          ...thresholdAlarms,
          // Set timestamp to IST
          timestamp: packetTimestamp,
        };

        if (atsRuntime.connectedDevices.has(mac)) {
          atsRuntime.connectedDevices.get(mac).lastSeen = Date.now();
        }

        // Track connected device socket and broadcast to any connected frontend clients
        // atsRuntime.connectedDevices.set(mac, socket);
        try {
          broadcastToWebClients(reading);
        } catch (err) {
          console.error("WebSocket broadcast failed:", err);
        }

        // Keep an in-memory cache of recent readings for API access (capped)
        latestReadings.push(reading);
        if (latestReadings.length > 400) latestReadings.shift();

        // Notify waiting test ASYNC - don't block reading flow
        if (
          atsRuntime.testWaitingForMAC &&
          mac === atsRuntime.testWaitingForMAC &&
          atsRuntime.deviceCommandWaiters.length > 0
        ) {
          setImmediate(() => {
            // if (atsRuntime.deviceCommandWaiters.length > 0) {
            //   const waiter = atsRuntime.deviceCommandWaiters[0];
            //   const shouldResolve = waiter(reading);
            //   if (shouldResolve) {
            //     atsRuntime.deviceCommandWaiters.shift();
            //     console.log(`✅ Test waiter resolved for MAC ${mac}`);
            //   }
            // }

            const remainingWaiters = [];

            for (const waiter of atsRuntime.deviceCommandWaiters) {
              let resolved = false;

              try {
                resolved = waiter(reading);
              } catch (err) {
                console.error("Waiter error:", err);
                resolved = true; // remove broken waiter
              }

              if (resolved) {
                console.log(`✅ One test waiter resolved for MAC ${mac}`);
              } else {
                remainingWaiters.push(waiter);
              }
            }

            atsRuntime.deviceCommandWaiters.length = 0;
            atsRuntime.deviceCommandWaiters.push(...remainingWaiters);
          });
        }
        socket.buffer = socket.buffer.slice(PACKET_LEN);

        debugger;
        if (eMS_LOGS)
          console.log(
            `✅ Packet processed successfully for MAC: ${mac}`,
            `Time: ${getFormattedDateTime()}`,
          );
      }
    } catch (err) {
      console.error("Packet parsing failed:", err.message);
      socket.destroy();
    }
  });

  // const removeConnectedDevice = () => {
  //   for (const [mac, device] of atsRuntime.connectedDevices.entries()) {
  //     if (device?.socket === socket) {
  //       atsRuntime.connectedDevices.delete(mac);
  //       console.log(`Device ${mac} disconnected`);
  //     }
  //   }
  // };

  // socket.on("end", removeConnectedDevice);
  // socket.on("close", removeConnectedDevice);

  // socket.on("error", (err) => {
  //   removeConnectedDevice();

  //   if (err.code !== "ECONNRESET") {
  //     console.error("Socket error:", err.message);
  //   }
  // });

  // socket.on("error", (err) => {
  //   if (err.code !== "ECONNRESET") {
  //     console.error("Socket error:", err.message);
  //   }
  // });

  // ============================================================
  // DEVICE SOCKET CLEANUP
  // ============================================================

  let deviceCleanupDone = false;

  const removeConnectedDevice = () => {
    // Prevent cleanup from running multiple times
    if (deviceCleanupDone) {
      return;
    }

    deviceCleanupDone = true;

    for (const [mac, device] of atsRuntime.connectedDevices.entries()) {
      // IMPORTANT:
      // Only remove the device if the stored socket is THIS socket.
      //
      // This prevents an old socket from deleting a newer connection
      // for the same device.
      if (device?.socket === socket) {
        atsRuntime.connectedDevices.delete(mac);

        console.log(`🔌 Device disconnected: ${mac}`);

        // Notify frontend
        broadcastTestStatus({
          type: "DEVICE_DISCONNECTED",
          mac,
          timestamp: getFormattedDateTime(),
        });

        console.log(
          `📱 Remaining connected devices:`,
          Array.from(atsRuntime.connectedDevices.keys()),
        );
      }
    }

    // If the socket was the device currently being tested,
    // clear the test waiting MAC.
    if (
      atsRuntime.testWaitingForMAC &&
      socket.deviceId === atsRuntime.testWaitingForMAC
    ) {
      console.log(`⚠️ Test device disconnected: ${socket.deviceId}`);

      atsRuntime.clearTestWaitForMAC();
    }
  };

  socket.on("end", () => {
    console.log(`🔌 TCP socket ended: ${clientInfo}`);

    removeConnectedDevice();
  });

  socket.on("close", () => {
    console.log(`🔌 TCP socket closed: ${clientInfo}`);

    removeConnectedDevice();
  });

  socket.on("error", (err) => {
    if (err.code !== "ECONNRESET") {
      console.error(`❌ TCP socket error ${clientInfo}:`, err.message);
    }

    removeConnectedDevice();
  });
});

const frontendBuildDir =
  process.env.FRONTEND_BUILD_DIR ||
  path.join(__dirname, "..", "iot-dashboard-frontend", "build");

if (fs.existsSync(path.join(frontendBuildDir, "index.html"))) {
  app.use(express.static(frontendBuildDir));
  app.get(/.*/, (req, res) => {
    res.sendFile(path.join(frontendBuildDir, "index.html"));
  });
} else {
  console.warn(`Frontend build not found at: ${frontendBuildDir}`);
}

// Start servers
tcpServer.listen(TCP_PORT, "0.0.0.0", () => {
  console.log(`✅ TCP server listening on port ${TCP_PORT}`);
});

app.listen(HTTP_PORT, "0.0.0.0", () => {
  console.log(`✅ HTTP server running on port ${HTTP_PORT}`);
});

console.log("🚀 All servers started successfully!");

const https = require("https");
const querystring = require("querystring");

const BASE_HOST = "assessment.ksensetech.com";
const BASE_PATH = "/api";
const API_KEY = "ak_d61b4c7b98303dfc8d788b9ff7d33c2091c2e0e41ba3df11";

// -------------------------
// Utility helpers
// -------------------------
function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function uniqueSorted(arr) {
  var seen = {};
  var result = [];

  for (var i = 0; i < arr.length; i++) {
    var value = arr[i];
    if (!seen[value]) {
      seen[value] = true;
      result.push(value);
    }
  }

  result.sort();
  return result;
}

function toNumber(value) {
  if (value === null || value === undefined) return null;

  if (typeof value === "number") {
    return isFinite(value) ? value : null;
  }

  if (typeof value === "string") {
    var trimmed = value.trim();
    if (!trimmed) return null;

    var num = Number(trimmed);
    return isFinite(num) ? num : null;
  }

  return null;
}

// -------------------------
// HTTPS request helper
// -------------------------
function httpRequest(method, path, body) {
  return new Promise(function (resolve, reject) {
    var data = body ? JSON.stringify(body) : null;

    var options = {
      hostname: BASE_HOST,
      path: path,
      method: method,
      headers: {
        "x-api-key": API_KEY,
        "Content-Type": "application/json"
      }
    };

    if (data) {
      options.headers["Content-Length"] = Buffer.byteLength(data);
    }

    var req = https.request(options, function (res) {
      var chunks = "";

      res.on("data", function (chunk) {
        chunks += chunk;
      });

      res.on("end", function () {
        var parsed = null;

        try {
          parsed = chunks ? JSON.parse(chunks) : {};
        } catch (e) {
          parsed = { raw: chunks };
        }

        resolve({
          statusCode: res.statusCode,
          body: parsed,
          raw: chunks
        });
      });
    });

    req.on("error", function (err) {
      reject(err);
    });

    if (data) {
      req.write(data);
    }

    req.end();
  });
}

// -------------------------
// Retry wrapper
// -------------------------
async function requestWithRetry(method, path, body, maxRetries) {
  var retries = typeof maxRetries === "number" ? maxRetries : 5;
  var attempt = 0;

  while (true) {
    try {
      var response = await httpRequest(method, path, body);

      if (response.statusCode === 429 || response.statusCode === 500 || response.statusCode === 503) {
        if (attempt >= retries) {
          throw new Error("HTTP " + response.statusCode + ": " + response.raw);
        }

        var delay = Math.min(1000 * Math.pow(2, attempt), 8000);
        await sleep(delay);
        attempt++;
        continue;
      }

      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error("HTTP " + response.statusCode + ": " + response.raw);
      }

      return response.body;
    } catch (error) {
      if (attempt >= retries) {
        throw error;
      }

      var retryDelay = Math.min(1000 * Math.pow(2, attempt), 8000);
      await sleep(retryDelay);
      attempt++;
    }
  }
}

// -------------------------
// API parsing
// -------------------------
function extractPatients(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.data)) return payload.data;
  if (payload && Array.isArray(payload.patients)) return payload.patients;
  if (payload && Array.isArray(payload.results)) return payload.results;
  return [];
}

function extractPagination(payload, fallbackPage, fallbackLimit) {
  var pg = {};

  if (payload && payload.pagination) {
    pg = payload.pagination;
  } else if (payload && payload.meta && payload.meta.pagination) {
    pg = payload.meta.pagination;
  }

  var page = toNumber(pg.page);
  var limit = toNumber(pg.limit);

  return {
    page: page !== null ? page : fallbackPage,
    limit: limit !== null ? limit : fallbackLimit,
    total: toNumber(pg.total),
    totalPages: toNumber(pg.totalPages),
    hasNext:
      typeof pg.hasNext === "boolean"
        ? pg.hasNext
        : typeof pg.next !== "undefined"
        ? Boolean(pg.next)
        : false
  };
}

// -------------------------
// Risk scoring logic
// -------------------------
function parseBloodPressure(bpValue) {
  if (bpValue === null || bpValue === undefined) {
    return { valid: false, systolic: null, diastolic: null };
  }

  if (typeof bpValue !== "string") {
    bpValue = String(bpValue);
  }

  var raw = bpValue.trim();
  if (!raw || raw.indexOf("/") === -1) {
    return { valid: false, systolic: null, diastolic: null };
  }

  var parts = raw.split("/");
  if (parts.length !== 2) {
    return { valid: false, systolic: null, diastolic: null };
  }

  var systolic = toNumber(parts[0]);
  var diastolic = toNumber(parts[1]);

  if (systolic === null || diastolic === null) {
    return { valid: false, systolic: null, diastolic: null };
  }

  return { valid: true, systolic: systolic, diastolic: diastolic };
}

function getBloodPressureScore(bpValue) {
  var parsed = parseBloodPressure(bpValue);

  if (!parsed.valid) {
    return { score: 0, invalid: true };
  }

  var systolic = parsed.systolic;
  var diastolic = parsed.diastolic;

  if (systolic >= 140 || diastolic >= 90) {
    return { score: 3, invalid: false };
  }

  if ((systolic >= 130 && systolic <= 139) || (diastolic >= 80 && diastolic <= 89)) {
    return { score: 2, invalid: false };
  }

  if (systolic >= 120 && systolic <= 129 && diastolic < 80) {
    return { score: 1, invalid: false };
  }

  if (systolic < 120 && diastolic < 80) {
    return { score: 0, invalid: false };
  }

  return { score: 0, invalid: false };
}

function getTemperatureScore(tempValue) {
  var temp = toNumber(tempValue);

  if (temp === null) {
    return { score: 0, invalid: true, hasFever: false };
  }

  if (temp >= 101.0) {
    return { score: 2, invalid: false, hasFever: true };
  }

  if (temp >= 99.6) {
    return { score: 1, invalid: false, hasFever: true };
  }

  return { score: 0, invalid: false, hasFever: false };
}

function getAgeScore(ageValue) {
  var age = toNumber(ageValue);

  if (age === null) {
    return { score: 0, invalid: true };
  }

  if (age > 65) {
    return { score: 2, invalid: false };
  }

  if (age >= 40 && age <= 65) {
    return { score: 1, invalid: false };
  }

  if (age < 40) {
    return { score: 0, invalid: false };
  }

  return { score: 0, invalid: false };
}

// -------------------------
// Patient processing
// -------------------------
function getPatientId(patient) {
  if (!patient) return null;
  if (patient.patient_id !== undefined && patient.patient_id !== null) return patient.patient_id;
  if (patient.patientId !== undefined && patient.patientId !== null) return patient.patientId;
  if (patient.id !== undefined && patient.id !== null) return patient.id;
  return null;
}

function analyzePatients(patients) {
  var highRiskPatients = [];
  var feverPatients = [];
  var dataQualityIssues = [];

  for (var i = 0; i < patients.length; i++) {
    var patient = patients[i];
    var patientId = getPatientId(patient);

    if (!patientId) continue;

    var bp = getBloodPressureScore(patient ? patient.blood_pressure : null);
    var temp = getTemperatureScore(patient ? patient.temperature : null);
    var age = getAgeScore(patient ? patient.age : null);

    var totalRisk = bp.score + temp.score + age.score;

    if (totalRisk >= 4) {
      highRiskPatients.push(patientId);
    }

    if (temp.hasFever) {
      feverPatients.push(patientId);
    }

    if (bp.invalid || temp.invalid || age.invalid) {
      dataQualityIssues.push(patientId);
    }
  }

  return {
    high_risk_patients: uniqueSorted(highRiskPatients),
    fever_patients: uniqueSorted(feverPatients),
    data_quality_issues: uniqueSorted(dataQualityIssues)
  };
}

// -------------------------
// Fetch all patients
// -------------------------
async function fetchPatientsPage(page, limit) {
  var qs = querystring.stringify({
    page: page,
    limit: limit
  });

  var path = BASE_PATH + "/patients?" + qs;
  return await requestWithRetry("GET", path, null, 5);
}

async function fetchAllPatients() {
  var allPatients = [];
  var page = 1;
  var limit = 5;

  while (true) {
    var payload = await fetchPatientsPage(page, limit);
    var patients = extractPatients(payload);
    var pagination = extractPagination(payload, page, limit);

    for (var i = 0; i < patients.length; i++) {
      allPatients.push(patients[i]);
    }

    if (pagination.hasNext) {
      page += 1;
      await sleep(250);
      continue;
    }

    if (pagination.totalPages && page < pagination.totalPages) {
      page += 1;
      await sleep(250);
      continue;
    }

    break;
  }

  return allPatients;
}

// -------------------------
// Submit assessment
// -------------------------
async function submitAssessment(resultPayload) {
  var path = BASE_PATH + "/submit-assessment";
  return await requestWithRetry("POST", path, resultPayload, 5);
}

// -------------------------
// Main
// -------------------------
async function main() {
  try {
    console.log("Fetching patients...");
    var patients = await fetchAllPatients();
    console.log("Fetched " + patients.length + " patients");

    var result = analyzePatients(patients);

    console.log("\nComputed submission payload:");
    console.log(JSON.stringify(result, null, 2));

    console.log("\nSubmitting assessment...");
    var submissionResponse = await submitAssessment(result);

    console.log("\nSubmission response:");
    console.log(JSON.stringify(submissionResponse, null, 2));
  } catch (error) {
    console.error("Error:", error.message);
    process.exit(1);
  }
}

main();
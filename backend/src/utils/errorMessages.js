function friendlyError(raw) {
  if (!raw) return "Unknown error occurred.";
  const str = String(raw);

  const detailedPrefixes = [
    "SQL Validation Error",
    "Column '",
    "Table '",
    "Invalid JOIN",
    "Row Multiplication",
    "Oracle SQL error",
    "ORA-",
  ];
  if (detailedPrefixes.some((p) => str.includes(p))) {
    return str.replace(/\s+/g, " ").trim().slice(0, 300);
  }

  const patterns = [
    [/Network is unreachable/i, "Unable to reach the server. Check that the host and port are correct and the database is running."],
    [/Connection refused|ECONNREFUSED/i, "Connection was refused. The server may not be running or a firewall is blocking access."],
    [/timed ?out|ETIMEDOUT|connectTimeoutMS|socketTimeoutMS|Timeout/i, "Connection timed out. The server is not responding — it may be overloaded or unreachable."],
    [/Access denied|Login failed|Authentication failed|Login incorrect/i, "Login failed. Please verify your username and password."],
    [/Unknown database|database.*does not exist/i, "The specified database was not found. Check the database name."],
    [/Can't connect to.*MySQL/i, "Unable to connect to the MySQL server. Verify the host and port."],
    [/could not connect to server|ENOTFOUND/i, "Unable to connect to the database server. Verify the host and port."],
    [/Topology Description|ServerDescription|AutoReconnect/i, "Cannot reach the database server. It may be offline or the connection details are wrong."],
    [/password authentication failed|no password supplied/i, "Login failed. Please verify your username and password."],
    [/1065|Query was empty/i, "The generated SQL query was empty. Please try rephrasing your question."],
  ];

  for (const [regex, message] of patterns) {
    if (regex.test(str)) return message;
  }

  const cleaned = str.replace(/\s+/g, " ").trim();
  return cleaned.length > 200 ? `${cleaned.slice(0, 200)}...` : cleaned;
}

module.exports = { friendlyError };

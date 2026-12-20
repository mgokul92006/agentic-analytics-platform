const crypto = require("crypto");
const db = require("./src/db");
const { initSchema } = require("./src/db/schema");
const { getPasswordHash } = require("./src/utils/security");

const PERMISSIONS_DATA = [
  ["database.create", "database", "create", "Create new database connections"],
  ["database.read", "database", "read", "View database connections"],
  ["database.update", "database", "update", "Update database connections"],
  ["database.delete", "database", "delete", "Delete database connections"],
  ["database.test", "database", "test", "Test database connections"],
  ["database.sync", "database", "sync", "Sync database schemas"],
  ["database.schema", "database", "schema", "View database schemas"],
  ["database.connect", "database", "connect", "Connect to databases"],
  ["query.execute", "query", "execute", "Execute SQL queries"],
  ["query.read", "query", "read", "View query history"],
  ["query.delete", "query", "delete", "Delete queries"],
  ["dashboard.create", "dashboard", "create", "Create dashboards"],
  ["dashboard.read", "dashboard", "read", "View dashboards"],
  ["dashboard.update", "dashboard", "update", "Update dashboards"],
  ["dashboard.delete", "dashboard", "delete", "Delete dashboards"],
  ["user.create", "user", "create", "Create users"],
  ["user.read", "user", "read", "View users"],
  ["user.update", "user", "update", "Update users"],
  ["user.delete", "user", "delete", "Delete users"],
  ["role.create", "role", "create", "Create roles"],
  ["role.read", "role", "read", "View roles"],
  ["role.update", "role", "update", "Update roles"],
  ["role.delete", "role", "delete", "Delete roles"],
  ["access.manage", "access", "manage", "Manage user access"],
  ["import.csv", "import", "csv", "Import CSV files"],
  ["import.history", "import", "history", "View import history"],
  ["export.pdf", "export", "pdf", "Export to PDF"],
  ["export.excel", "export", "excel", "Export to Excel"],
  ["export.png", "export", "png", "Export to PNG"],
  ["audit.read", "audit", "read", "View audit logs"],
];

const ROLES_DATA = {
  SuperAdmin: {
    description: "Company owner with full unrestricted system access",
    is_system: true,
  },
  Admin: {
    description: "Company administrator with user, database, query, and audit management",
    is_system: true,
  },
  Analyst: {
    description: "Can create connections, query data and build dashboards",
    is_system: true,
  },
  Viewer: {
    description: "Can view shared dashboards and reports",
    is_system: true,
  },
};

async function seed({ skipExit = false } = {}) {
  await db.waitForDb();
  await initSchema();

  // Ensure a default company exists if none exist yet
  let defaultCompany = await db.queryOne("SELECT * FROM companies LIMIT 1");
  if (!defaultCompany) {
    defaultCompany = await db.queryOne(
      "INSERT INTO companies (name, description) VALUES ($1, $2) RETURNING *",
      ["Default Company", "Primary organization"]
    );
  }

  for (const [name, resource, action, desc] of PERMISSIONS_DATA) {
    const existing = await db.queryOne("SELECT id FROM permissions WHERE name = $1", [name]);
    if (!existing) {
      await db.query(
        "INSERT INTO permissions (name, resource, action, description) VALUES ($1, $2, $3, $4)",
        [name, resource, action, desc]
      );
    }
  }

  const permsRes = await db.query("SELECT id, name FROM permissions");
  const allPermsMap = new Map(permsRes.rows.map((p) => [p.name, p.id]));

  for (const [roleName, roleInfo] of Object.entries(ROLES_DATA)) {
    let role = await db.queryOne("SELECT * FROM roles WHERE name = $1", [roleName]);
    if (role) {
      await db.query("UPDATE roles SET description = $1, is_system = $2 WHERE id = $3", [
        roleInfo.description,
        roleInfo.is_system,
        role.id,
      ]);
    } else {
      role = await db.queryOne(
        "INSERT INTO roles (name, description, is_system) VALUES ($1, $2, $3) RETURNING *",
        [roleName, roleInfo.description, roleInfo.is_system]
      );
    }

    let permIds = [];
    if (roleName === "SuperAdmin") {
      permIds = [...allPermsMap.values()];
    } else if (roleName === "Admin") {
      permIds = [...allPermsMap.entries()]
        .filter(([n]) => !n.startsWith("role.create") && !n.startsWith("role.delete") && !n.startsWith("role.update"))
        .map(([, id]) => id);
    } else if (roleName === "Analyst") {
      permIds = [...allPermsMap.entries()]
        .filter(([n]) => ["database.", "query.", "dashboard.", "import.", "export."].some((p) => n.startsWith(p)))
        .map(([, id]) => id);
    } else if (roleName === "Viewer") {
      permIds = [...allPermsMap.entries()]
        .filter(([n]) => ["database.read", "query.read", "dashboard.read"].includes(n))
        .map(([, id]) => id);
    }

    const grantedRes = await db.query("SELECT permission_id FROM role_permissions WHERE role_id = $1", [role.id]);
    const grantedSet = new Set(grantedRes.rows.map((r) => r.permission_id));
    for (const pid of permIds) {
      if (!grantedSet.has(pid)) {
        await db.query("INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2)", [role.id, pid]);
      }
    }
  }

  const superadminRole = await db.queryOne("SELECT * FROM roles WHERE name = 'SuperAdmin'");
  const adminEmail = process.env.ADMIN_EMAIL || process.env.FIRST_SUPERUSER || "admin@agentic.com";
  const adminName = process.env.ADMIN_NAME || process.env.FIRST_SUPERUSER_NAME || "System Admin";
  const existingAdmin = await db.queryOne("SELECT * FROM users WHERE LOWER(email) = LOWER($1)", [adminEmail]);

  if (!existingAdmin) {
    const adminPassword =
      process.env.ADMIN_PASSWORD ||
      process.env.FIRST_SUPERUSER_PASSWORD ||
      crypto.randomBytes(12).toString("base64url");

    const adminUser = await db.queryOne(
      `INSERT INTO users (email, password_hash, full_name, company_id, is_active)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [adminEmail, getPasswordHash(adminPassword), adminName, defaultCompany ? defaultCompany.id : null, true]
    );

    if (defaultCompany && !defaultCompany.owner_id) {
      await db.query("UPDATE companies SET owner_id = $1 WHERE id = $2", [adminUser.id, defaultCompany.id]);
    }
    if (superadminRole) {
      await db.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [
        adminUser.id,
        superadminRole.id,
      ]);
    }
    if (!skipExit) {
      console.log(`Seed completed! Admin login: ${adminEmail} / ${adminPassword}`);
    }
  } else if (!skipExit) {
    console.log("Seed completed! Admin user already exists.");
  }

  // Ensure every company owner has SuperAdmin role
  const companies = (await db.query("SELECT * FROM companies")).rows;
  for (const comp of companies) {
    if (comp.owner_id && superadminRole) {
      const hasRole = await db.queryOne(
        "SELECT id FROM user_roles WHERE user_id = $1 AND role_id = $2",
        [comp.owner_id, superadminRole.id]
      );
      if (!hasRole) {
        await db.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [
          comp.owner_id,
          superadminRole.id,
        ]);
      }
    }
  }
}

if (require.main === module) {
  seed({ skipExit: false })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("[seed] Failed:", err);
      process.exit(1);
    });
}

module.exports = { seed };

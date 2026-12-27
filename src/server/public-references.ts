import "server-only";
import { withReadDatabase } from "./database";

function integer(value: unknown, minimum = Number.MIN_SAFE_INTEGER): number {
  if (typeof value === "string" && /^-?[0-9]+$/.exec(value)?.[0] === value) {
    value = Number(value);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error("Invalid reference integer");
  }
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid reference text");
  return value;
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}

function boolean(value: unknown): boolean {
  if (value !== 0 && value !== 1) throw new Error("Invalid reference boolean");
  return value === 1;
}

function timestamp(value: unknown): string | null {
  if (value === null) return null;
  const parts = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})?$/.exec(text(value));
  if (!parts) throw new Error("Invalid reference timestamp");
  const local = new Date(`${parts[1]}T${parts[2]}Z`);
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== `${parts[1]}T${parts[2]}`) {
    throw new Error("Invalid reference calendar date");
  }
  const date = new Date(`${parts[1]}T${parts[2]}${parts[4] ?? "Z"}`);
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid reference timestamp");
  return date.toISOString().replace(".000Z", `.${(parts[3] ?? "").padEnd(6, "0")}Z`);
}

type Row = Record<string, unknown>;

export async function listInterests() {
  return withReadDatabase(async (database) => {
    const rows = await database.all<Row>(
      `SELECT id, name, category, icon, created_at FROM interests ORDER BY ${database.dialect === "mysql" ? "BINARY category ASC, BINARY name ASC" : "category ASC, name ASC"}`,
    );
    return rows.map((row) => ({
      id: integer(row.id, 1),
      name: text(row.name),
      category: text(row.category),
      icon: nullableText(row.icon),
      createdAt: timestamp(row.created_at),
    }));
  });
}

export async function listPersonalityTraits() {
  return withReadDatabase(async (database) => {
    const rows = await database.all<Row>(
      `SELECT id, label, emoji FROM personality_traits ORDER BY ${database.dialect === "mysql" ? "BINARY label" : "label"} ASC`,
    );
    return rows.map((row) => ({
      id: integer(row.id, 1),
      label: text(row.label),
      emoji: text(row.emoji),
    }));
  });
}

export async function listDenominations() {
  return withReadDatabase(async (database) => {
    const rows = await database.all<Row>(`
      SELECT d.id, d.name, d.slug, d.description, d.history, d.beliefs,
        d.logo, d.website, d.founded_year, d.founder, d.color, d.is_active,
        d.sort_order, d.created_at, d.updated_at,
        (SELECT COUNT(*) FROM churches c WHERE c.denomination_id = d.id AND c.deleted_at IS NULL) AS churches_count,
        (SELECT COUNT(*) FROM profiles p WHERE p.denomination_id = d.id AND p.deleted_at IS NULL) AS profiles_count,
        (SELECT COUNT(*) FROM churches c WHERE c.denomination_id = d.id AND c.deleted_at IS NULL AND c.is_active = 1) AS active_churches_count,
        (SELECT COUNT(*) FROM churches c WHERE c.denomination_id = d.id AND c.deleted_at IS NULL AND c.is_verified = 1) AS verified_churches_count
      FROM denominations d
      WHERE d.is_active = 1 AND d.deleted_at IS NULL
      ORDER BY d.sort_order ASC, ${database.dialect === "mysql" ? "BINARY d.name" : "d.name"} ASC
    `);

    const practiceRows = await database.all<Row>(`
      SELECT p.id, p.name, p.slug, p.description, p.category, p.tradition,
        p.color, p.icon, p.is_active, p.sort_order, p.created_at, p.updated_at,
        dp.denomination_id, dp.church_practice_id
      FROM church_practices p
      JOIN denomination_practices dp ON dp.church_practice_id = p.id
      JOIN denominations d ON d.id = dp.denomination_id
      WHERE d.is_active = 1 AND d.deleted_at IS NULL
    `);
    const practices = practiceRows.map((row) => ({
      id: integer(row.id, 1),
      name: text(row.name),
      slug: text(row.slug),
      description: nullableText(row.description),
      category: nullableText(row.category),
      tradition: nullableText(row.tradition),
      color: nullableText(row.color),
      icon: nullableText(row.icon),
      is_active: boolean(row.is_active),
      sort_order: integer(row.sort_order),
      created_at: timestamp(row.created_at),
      updated_at: timestamp(row.updated_at),
      pivot: {
        denomination_id: integer(row.denomination_id, 1),
        church_practice_id: integer(row.church_practice_id, 1),
      },
    }));

    return rows.map((row) => {
      const id = integer(row.id, 1);
      const name = text(row.name);
      const churchesCount = integer(row.churches_count, 0);
      const profilesCount = integer(row.profiles_count, 0);
      return {
        id,
        name,
        slug: text(row.slug),
        description: nullableText(row.description),
        history: nullableText(row.history),
        beliefs: nullableText(row.beliefs),
        practices: practices.filter((practice) => practice.pivot.denomination_id === id),
        logo: nullableText(row.logo),
        website: nullableText(row.website),
        founded_year: nullableText(row.founded_year),
        founder: nullableText(row.founder),
        color: nullableText(row.color),
        is_active: boolean(row.is_active),
        sort_order: integer(row.sort_order),
        churches_count: churchesCount,
        profiles_count: profilesCount,
        total_members: integer(churchesCount + profilesCount, 0),
        active_churches_count: integer(row.active_churches_count, 0),
        verified_churches_count: integer(row.verified_churches_count, 0),
        display_name: name,
        created_at: timestamp(row.created_at),
        updated_at: timestamp(row.updated_at),
      };
    });
  });
}

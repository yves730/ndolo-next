const values = new Map<string, string>();

const storage = {
  async getItem(key: string) { return values.get(key) ?? null; },
  async setItem(key: string, value: string) {
    if (typeof value !== "string") throw new Error("Native storage requires string values");
    values.set(key, value);
  },
  async multiRemove(keys: string[]) { for (const key of keys) values.delete(key); },
  async clear() { values.clear(); },
};

export default storage;

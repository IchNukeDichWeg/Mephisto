// A map that keeps its `limit` most recently used entries. A Map lists its keys in the order they went in, so
// an entry that is read or written again goes in again, and the first key is the one unused for longest.
class LRU {
    constructor(limit = 10) {
        this.limit = limit;
        this.map = new Map();
    }

    get(key) {
        if (!this.map.has(key)) return undefined;
        const value = this.map.get(key);
        this.set(key, value);
        return value;
    }

    set(key, value) {
        this.map.delete(key);
        this.map.set(key, value);
        if (this.map.size > this.limit) this.map.delete(this.map.keys().next().value);
    }

    // newest first: content-script.js stores this list and reads it back
    toJSON() {
        return Array.from(this.map, ([key, value]) => ({key, value})).reverse();
    }
}

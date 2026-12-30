// 每个页面实例一份。命中缓存或没有加载器，也要让上一次异步请求失效。
export function createPageLoader(state) {
  const cache = new Map();
  let seq = 0;

  function cancel() {
    seq += 1;
    state.loading = false;
  }

  async function load({ key, request, force, onLoaded } = {}) {
    const current = ++seq;
    state.error = null;
    if (!request || (!force && cache.has(key))) {
      state.data = request ? cache.get(key) : {};
      state.loading = false;
      // 服务端可能把越界页码调回最后一页，缓存命中时也要应用同一份分页信息。
      if (request && onLoaded) onLoaded(state.data);
      return;
    }
    state.loading = true;
    try {
      const data = await request();
      if (current !== seq) return;
      state.data = data;
      cache.set(key, data);
      if (onLoaded) onLoaded(data);
    } catch (err) {
      if (current === seq) { state.error = err; state.data = null; }
    } finally {
      if (current === seq) state.loading = false;
    }
  }

  return { load, cancel, clear() { cancel(); cache.clear(); } };
}

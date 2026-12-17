const GARMIN = "https://personal.connectapi.garmin.com";
const FORWARDED = ["authorization", "accept"];

export default {
  fetch(request) {
    const url = new URL(request.url);
    const headers = new Headers();
    for (const name of FORWARDED) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return fetch(GARMIN + url.pathname + url.search, {
      method: request.method,
      headers,
      body: request.body,
    });
  },
};

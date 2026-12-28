export const FAKE_GIPHY_KEY = "synthetic-giphy-key";

export const FAKE_KLIPY_KEY = "synthetic-klipy-key";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

export interface FakeGifOptions {
  readonly offTopic?: number;
}

export function fakeGifProvider(options: FakeGifOptions = {}) {
  const requests: string[] = [];

  const transport: typeof fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url.href);
    const indexes = [1, 2, 3];
    const title = (index: number) => index <= (options.offTopic ?? 0) ? `Funny Internet GIF ${index}` : `${url.searchParams.get("q") ?? ""} GIF ${index}`;

    if (url.hostname === "api.giphy.com" && url.pathname === "/v1/gifs/search") {
      if (url.searchParams.get("api_key") !== FAKE_GIPHY_KEY) return new Response("{}", { status: 401 });

      return Response.json({ data: indexes.map(index => ({ url: `https://giphy.com/gifs/synthetic-${index}`, title: title(index), images: { original_still: { url: `https://media.giphy.com/media/${index}/giphy_s.gif` } } })) });
    }

    if (url.hostname === "api.klipy.com" && url.pathname === `/api/v1/${FAKE_KLIPY_KEY}/gifs/search`) {
      return Response.json({ result: true, data: { data: indexes.map(index => ({
        slug: `synthetic-${index}`,
        title: title(index),
        file: {
          md: { gif: { url: `https://static.klipy.com/ii/${index}.gif` }, jpg: { url: `https://static.klipy.com/ii/${index}.jpg` } },
          sm: { jpg: { url: `https://static.klipy.com/ii/${index}-sm.jpg` } },
        },
      })) } });
    }

    if (url.hostname === "static.klipy.com" && url.pathname.endsWith(".jpg")) return new Response(PNG, { status: 200 });

    return new Response("Not found", { status: 404 });
  };

  return { requests, transport };
}

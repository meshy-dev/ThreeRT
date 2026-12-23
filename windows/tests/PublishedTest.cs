using System.Net;
using System.Text;
using ThreeRT;

// The copies the library keeps of what publishers change (Published.cs), against a server in memory. The same cases as
// macos/tests/content.swift.
static class PublishedTest
{
    sealed class Server : HttpMessageHandler
    {
        public Func<HttpResponseMessage>? Reply;
        public HttpRequestMessage Asked = new();
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
        {
            Asked = request;
            return Reply == null ? throw new HttpRequestException("offline") : Task.FromResult(Reply());
        }
    }
    static void Expect(bool ok, string what) { if (!ok) throw new Exception("Published content: " + what); }

    public static async Task Run()
    {
        var folder = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"));
        try
        {
            var server = new Server();
            var store = new Revalidated(folder, new HttpClient(server));
            const string url = "https://example.test/HEAD/poster.webp";
            byte[] B(string s) => Encoding.UTF8.GetBytes(s);
            HttpResponseMessage R(int code, string body = "", string? etag = null)
            {
                var r = new HttpResponseMessage((HttpStatusCode)code) { Content = new ByteArrayContent(B(body)) };
                if (etag != null) r.Headers.TryAddWithoutValidation("ETag", $"\"{etag}\"");
                return r;
            }
            string? Sent() => server.Asked.Headers.TryGetValues("If-None-Match", out var v) ? v.Single() : null;
            Task<Revalidated.Answer> Check(Revalidated s) => s.Check(url, 64, d => Task.FromResult(Encoding.UTF8.GetString(d).StartsWith("picture")));
            async Task<bool> Fails(Revalidated s) { try { await Check(s); return false; } catch { return true; } }

            Expect(store.Kept(url) == null, "empty");
            server.Reply = () => R(200, "picture 1", "1");
            Expect((await Check(store)).Changed && Sent() == null, "first");
            var later = new Revalidated(folder, new HttpClient(server));
            Expect(later.Kept(url)!.SequenceEqual(B("picture 1")), "kept across launches");
            server.Reply = () => R(304);
            var same = await Check(later);
            Expect(!same.Changed && same.Data.SequenceEqual(B("picture 1")) && Sent() == "\"1\"", "unchanged");
            server.Reply = () => R(200, "picture 2", "2");
            Expect((await Check(later)).Changed && later.Kept(url)!.SequenceEqual(B("picture 2")), "replaced at the same address");
            foreach (var reply in new Func<HttpResponseMessage>?[] { null, () => R(500), () => R(404), () => R(200, "picture" + new string('x', 100)) })
            {
                server.Reply = reply;
                Expect(await Fails(later) && later.Kept(url)!.SequenceEqual(B("picture 2")), "a failure keeps the good copy");
            }
            // A file this PC cannot use: refused once, then asked for by its own ETag, so it is not downloaded each time.
            later = new Revalidated(folder, new HttpClient(server));
            server.Reply = () => R(200, "<html>", "x");
            Expect(await Fails(later) && Sent() == "\"2\"", "refused");
            server.Reply = () => R(304);
            Expect(await Fails(later) && Sent() == "\"x\"" && later.Kept(url)!.SequenceEqual(B("picture 2")), "still refused");
            server.Reply = () => R(200, "picture 3", "3");
            Expect((await Check(later)).Changed, "usable again");
            // A stop between the two writes.
            File.WriteAllBytes(later.File(url), B("picture 1"));
            Expect(later.Kept(url) == null, "torn");
            await Check(later);
            Expect(Sent() == null && later.Kept(url)!.SequenceEqual(B("picture 3")), "healed");
            later.Forget(url);
            Expect(later.Kept(url) == null && Directory.GetFiles(folder).Length == 0, "forgotten");

            var now = DateTime.UtcNow;
            var clock = new RefreshClock();
            Expect(clock.Due(now), "due at launch");
            clock.Finished(true, now);
            Expect(!clock.Due(now.AddSeconds(299)) && clock.Due(now.AddSeconds(300)), "interval");
            clock.Finished(false, now);
            Expect(!clock.Due(now.AddSeconds(29)) && clock.Due(now.AddSeconds(30)), "retry");

            string a = new('a', 64), b = new('b', 64), c = new('c', 64), d = new('d', 64);
            var plan = B("{\"format\":9,\"files\":{\"x\":{\"sha256\":\"" + a + "\"}},\"later\":[{\"deep\":\"" + b + "\"}],\"name\":\"" + a.ToUpperInvariant() + "\"}");
            Expect(Retention.Digests(plan)!.SetEquals([a, b]) && Retention.Digests(B("{")) == null, "digests");
            var old = now - Retention.Grace - TimeSpan.FromSeconds(1);
            Expect(Retention.Removable([(a, old), (b, now), (c, now), (d, old)], [a], [a, b], now).SequenceEqual([b, d]), "removable");
            Console.WriteLine("Published content tests passed");
        }
        finally { try { Directory.Delete(folder, true); } catch { } }
    }
}

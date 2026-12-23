// What publishers change without asking the app: a repository's threert.json, its poster, a package's files.json. Each
// lives at an address that keeps its name while its bytes change. This file has the rules for the copies the app keeps of
// them (docs/CONTENT-UPDATES.md): show the last good copy at once, ask the server whether it changed, replace it only
// with bytes that work. No WinUI and no app state, so windows/tests can run it. macos/ThreeRT/Published.swift is the same.
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace ThreeRT;

/// The last good copy of each address, with the validators its server gave.
public sealed class Revalidated(string folder, HttpClient client)
{
    public sealed record Answer(byte[] Data, bool Changed);
    public sealed class Status(int code) : Exception("HTTP " + code) { public int Code => code; }

    /// Files this PC could not use (a WebP without its codec), by address, with their ETag: not downloaded again until
    /// they change or the app restarts.
    readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> refused = new();

    static string Hex(byte[] data) => Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();
    /// Where the copy of `url` is, when there is one (Kept).
    public string File(string url) => Path.Combine(folder, Hex(Encoding.UTF8.GetBytes(url))[..40]);

    (byte[] Data, JsonObject Note)? Load(string url)
    {
        try
        {
            var data = System.IO.File.ReadAllBytes(File(url));
            // A stop between the two writes leaves a body its note does not describe. Its validators would then keep the
            // wrong bytes for good.
            if (JsonNode.Parse(System.IO.File.ReadAllText(File(url) + ".json")) is JsonObject note && J.S(note["sha256"]) == Hex(data)) return (data, note);
        }
        catch { }
        return null;
    }

    /// The copy on disk. No network.
    public byte[]? Kept(string url) => Load(url)?.Data;

    public void Forget(string url)
    {
        try { System.IO.File.Delete(File(url) + ".json"); System.IO.File.Delete(File(url)); } catch { }
    }

    /// The bytes `url` has now. An unchanged file costs one request without a body (304). Bytes `works` refuses, such as a
    /// hotel's sign-in page or half a picture, throw and leave the kept copy as it is.
    public async Task<Answer> Check(string url, int limit, Func<byte[], Task<bool>> works, double seconds = 10)
    {
        var before = Load(url);
        using var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(seconds));
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
        var skip = refused.TryGetValue(url, out var bad);
        if (skip) request.Headers.TryAddWithoutValidation("If-None-Match", bad);
        else if (J.S(before?.Note["etag"]) is { } etag) request.Headers.TryAddWithoutValidation("If-None-Match", etag);
        else if (J.S(before?.Note["modified"]) is { } modified) request.Headers.TryAddWithoutValidation("If-Modified-Since", modified);
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel.Token);
        if (response.StatusCode == HttpStatusCode.NotModified && !skip && before is { } same) return new Answer(same.Data, false);
        var wrong = new Failure(Path.GetFileName(new Uri(url).AbsolutePath) + " is not what it should be");
        if (response.StatusCode == HttpStatusCode.NotModified && skip) throw wrong;
        if (response.StatusCode != HttpStatusCode.OK) throw new Status((int)response.StatusCode);
        if (response.Content.Headers.ContentLength > limit) throw wrong;
        var data = await response.Content.ReadAsByteArrayAsync(cancel.Token);
        var tag = response.Headers.ETag?.ToString();
        if (data.Length > limit || !await works(data))
        {
            if (tag != null) refused[url] = tag;
            throw wrong;
        }
        refused.TryRemove(url, out _);
        var note = new JsonObject { ["sha256"] = Hex(data) };
        if (tag != null) note["etag"] = tag;
        if (response.Content.Headers.LastModified is { } at) note["modified"] = at.ToString("R");
        var changed = J.S(before?.Note["sha256"]) != Hex(data);
        try
        {
            Directory.CreateDirectory(folder);
            if (changed) Write(File(url), data);
            Write(File(url) + ".json", Encoding.UTF8.GetBytes(note.ToJsonString()));
        }
        catch { /* A full disk: the answer is still good for this session. */ }
        return new Answer(data, changed);
    }

    static void Write(string path, byte[] data)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try { System.IO.File.WriteAllBytes(temp, data); System.IO.File.Move(temp, path, overwrite: true); }
        finally { System.IO.File.Delete(temp); }
    }

    /// Any JSON object: the publisher's word, whether or not this client can read all of it.
    public static Task<bool> IsJson(byte[] data)
    {
        try { return Task.FromResult(JsonNode.Parse(data) is JsonObject); } catch { return Task.FromResult(false); }
    }
}

/// When the library asks again. Not on every glance at the app, and soon after a failure.
public sealed class RefreshClock
{
    public static readonly TimeSpan Interval = TimeSpan.FromMinutes(5), Retry = TimeSpan.FromSeconds(30);
    DateTime next = DateTime.MinValue;
    public bool Due(DateTime now) => now >= next;
    /// `reached`: at least one publisher answered.
    public void Finished(bool reached, DateTime now) => next = now + (reached ? Interval : Retry);
}

/// A project's published package, when the app last asked.
public sealed class Published
{
    /// The files.json asked for. A manifest can name another one since.
    public Uri? Url { get; set; }
    /// SHA-256 of its bytes: what identifies a package. Publishers may keep a version number while files change.
    public string Digest { get; set; } = "";
    public string? Version { get; set; }
    /// Why this client cannot open it.
    public string? Problem { get; set; }
    /// Bytes an update moves: the files this PC does not have.
    public long Download { get; set; }
    public DateTime Checked { get; set; }
}

/// Which downloaded files may go. A file stays while any installed package or bundled title names it.
public static class Retention
{
    /// An interrupted download keeps what it has for this long, so the next try continues it.
    public static readonly TimeSpan Grace = TimeSpan.FromDays(7);

    /// Every SHA-256 a plan names, wherever a later format puts it. null when the plan cannot be read: then nothing may go.
    public static HashSet<string>? Digests(byte[] plan)
    {
        var found = new HashSet<string>();
        void Visit(JsonNode? n)
        {
            if (n is JsonObject o) foreach (var (_, v) in o) Visit(v);
            else if (n is JsonArray a) foreach (var v in a) Visit(v);
            else if (J.S(n) is { Length: 64 } s && s.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f')) found.Add(s);
        }
        try { Visit(JsonNode.Parse(plan)); } catch { return null; }
        return found;
    }

    /// `released`: what a replaced or removed package named. Those go at once, other unnamed files after `Grace`.
    public static List<string> Removable(IEnumerable<(string Sha, DateTime Added)> files, HashSet<string> named, HashSet<string> released, DateTime now) =>
        files.Where(f => !named.Contains(f.Sha) && (released.Contains(f.Sha) || now - f.Added > Grace)).Select(f => f.Sha).ToList();
}

// The library: projects from GitHub, and the Meshy Land titles this build checked (Resources\page\catalog.json, the
// Android catalog with its module plans), which the library shows only when Settings turns them on
// (Preferences.MeshyLand). A GitHub project is any repository with a threert.json at its root that
// names a published package (docs/desktop-client.md): the package's files.json lists every file with its digest, the
// app downloads them once and opens the project from that copy. macos/ThreeRT/Library.swift is the same on macOS.
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ThreeRT;

public static class J
{
    public static string? S(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
    public static int? I(JsonNode? n) => n is JsonValue v ? v.TryGetValue<int>(out var x) ? x : v.TryGetValue<double>(out var d) ? (int)d : null : null;
    public static long L(JsonNode? n) => n is JsonValue v ? v.TryGetValue<long>(out var x) ? x : v.TryGetValue<double>(out var d) ? (long)d : 0 : 0;
    public static bool B(JsonNode? n) => n is JsonValue v && v.TryGetValue<bool>(out var b) && b;
}

/// A package's files.json: what to download, and the plan the page runs.
public sealed class PackageFiles
{
    public sealed record File(string Sha256, long Bytes);
    public int Format;
    public string? Name, Version, Renderer, Html;
    public string Entry = "";
    public int? Resolution;
    public Dictionary<string, File> Files = new();
    /// The page's module plan (android/runtime/modules.ts), kept as JSON.
    public JsonObject Modules = new();
    public JsonObject? Hybrid;

    public long Total => Files.Values.Sum(f => f.Bytes);

    public static PackageFiles Parse(byte[] data)
    {
        if (JsonNode.Parse(data) is not JsonObject o) throw new Failure("The package's files.json is not valid");
        var f = new PackageFiles
        {
            Format = J.I(o["format"]) ?? 0,
            Name = J.S(o["name"]), Version = J.S(o["version"]), Renderer = J.S(o["renderer"]), Html = J.S(o["html"]),
            Entry = J.S(o["entry"]) ?? "",
            Resolution = J.I(o["resolution"]),
            Modules = o["modules"]?.DeepClone() as JsonObject ?? new(),
            Hybrid = o["hybrid"]?.DeepClone() as JsonObject,
        };
        if (f.Format != 1) throw new Failure($"This package needs a newer ThreeRT (format {f.Format})");
        if (o["files"] is JsonObject files)
            foreach (var (path, v) in files)
                if (J.S(v?["sha256"]) is { } sha) f.Files[path] = new File(sha, J.L(v?["bytes"]));
        if (f.Modules[f.Entry] is not JsonObject entry || J.S(entry["sha256"]) == null) throw new Failure($"The package's files.json has no plan for {f.Entry}");
        return f;
    }
}

/// What a package costs: the bytes a download moves and the bytes it keeps. Servers often compress a package's files on
/// the way (EdinburghRT's are stored brotli-compressed: 643 MB of files, 206 MB over the network), so the files.json
/// sizes overstate the download. Library.Probe asks the server: a HEAD request per file with the encodings the app
/// accepts, whose Content-Length is what a download of it moves. A file whose server names no length (compressed on the
/// fly) counts at its full size, so Transfer is then an upper bound. macos/ThreeRT/Library.swift's PackageSize.
public sealed class PackageSize
{
    /// The files.json (SHA-256 of its bytes) these are for.
    public string Digest { get; set; } = "";
    /// Bytes to download.
    public long Transfer { get; set; }
    /// Bytes stored: the files decoded.
    public long Disk { get; set; }
    /// Every file's server named its length.
    public bool Exact { get; set; }
    /// Path in files.json → bytes it moves, for progress.
    public Dictionary<string, long> Files { get; set; } = new();

    public string Download => (Exact ? "" : "≈") + Format.Bytes(Transfer);
    /// "206 MB download · 643 MB on disk".
    public string Line => $"{Download} download · {Format.Bytes(Disk)} on disk";
}

/// A project from GitHub.
public sealed class Project
{
    public string Repo { get; set; } = "";
    public string Name { get; set; } = "";
    public string Summary { get; set; } = "";
    public string Renderer { get; set; } = "webgpu";
    public string? Package { get; set; }
    public string? Web { get; set; }
    public string? Poster { get; set; }
    public string? Version { get; set; }
    public int? Resolution { get; set; }
    /// The digest of the files.json installed, and its size on disk.
    public string? Installed { get; set; }
    public long? Bytes { get; set; }
    /// The published package's download and disk sizes (Library.Measure).
    public PackageSize? Size { get; set; }
    public bool Featured { get; set; }
    /// What each way of playing it needs (threert.json `input`; android/INPUT.md). null: it declares none, and plays
    /// in the device's mode.
    public JsonObject? Input { get; set; }

    public string Id => "github.com/" + Repo;
    public string Owner => Repo.Split('/')[0];
    public string Page => "https://github.com/" + Repo;
    /// The package's files.json.
    public Uri? FilesUrl
    {
        get
        {
            if (Package == null || !Uri.TryCreate(Package, UriKind.Absolute, out var url) || url.Scheme != "https") return null;
            if (!url.AbsolutePath.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
                url = new Uri(url.AbsoluteUri.EndsWith('/') ? url.AbsoluteUri + "files.json" : url.AbsoluteUri + "/files.json");
            return url;
        }
    }

    public Project Copy() => (Project)MemberwiseClone();

    public static Project Edinburgh() => new()
    {
        Repo = "threert/EdinburghRT", Name = "EdinburghRT",
        Summary = "Walk the Royal Mile past St Giles' Cathedral, ray traced: 3.95 million triangles of Edinburgh's Old Town, with hardware ray-traced shadows, reflections and indirect light.",
        Renderer = "hybrid", Package = "https://edinburgh.threert.app/threert/", Web = "https://edinburgh.threert.app/play/",
        Poster = "https://raw.githubusercontent.com/threert/EdinburghRT/HEAD/docs/royal-mile.webp", Resolution = 1080, Featured = true,
        Input = new JsonObject
        {
            ["touch"] = new JsonObject { ["needs"] = new JsonArray("input.touch"), ["controls"] = "page" },
            ["keyboard"] = new JsonObject { ["needs"] = new JsonArray("input.text", "input.pointer") },
        },
    };
}

/// A Meshy Land title from the catalog.
public sealed record Title(string Id, string Name, string Author, string Genre, string Summary, string Renderer, string? Page, bool Multiplayer);

/// An install under way, in bytes over the network (PackageSize.Transfer: what a progress bar should count).
public sealed class Install
{
    public long Done, Total;
    /// The total is an upper bound (PackageSize.Exact).
    public bool Exact = true;
    public string? Failure;
    public double Fraction => Total > 0 ? Math.Min(1, (double)Done / Total) : 0;
    /// "48 MB of 206 MB", or what it is doing before it knows.
    public string Line => Total > 0 ? $"{Format.Bytes(Interlocked.Read(ref Done))} of {(Exact ? "" : "≈")}{Format.Bytes(Total)}" : "Reading the package…";
}

/// What the player opens: a checked Meshy Land title or a GitHub project's package.
public sealed record Launch(
    string Id, string Title,
    /// The catalog entry the page reads as `boot.game`, its plan in `revision`.
    JsonObject Game,
    /// The publisher's index.html.
    Uri Url,
    /// "webgpu" | "webgl" | "hybrid".
    string Renderer,
    Resources.Scope Scope,
    Dictionary<Uri, string> Pins,
    /// The most pixels (height) the title asks for.
    int Resolution)
{
    /// A package's files as stored (its files.json total), for the loading card's progress; 0 for a hosted title.
    public long Bytes { get; init; }
}

public sealed class Library
{
    public static readonly Library Shared = new();

    public List<Title> Titles { get; } = [];
    public List<Project> Projects { get; private set; } = [];
    /// Pictures: a catalog cover's bytes, a bundled file, or a poster's address.
    public Dictionary<string, string> Covers { get; } = new();
    public Dictionary<string, Install> Installs { get; } = new();
    public string? Problem { get; private set; }
    /// Something in the library changed (on the UI thread).
    public event Action? Changed;
    readonly Dictionary<string, JsonObject> entries = new();
    Microsoft.UI.Dispatching.DispatcherQueue? ui;

    static string Page => Path.Combine(Program.Resources, "page");

    Library() { }

    public void Load()
    {
        ui = Microsoft.UI.Dispatching.DispatcherQueue.GetForCurrentThread();
        LoadCatalog();
        LoadProjects();
        _ = RefreshAndMeasure();
    }

    async Task RefreshAndMeasure()
    {
        await Refresh();
        foreach (var p in Projects.ToList()) if (!IsInstalled(p)) await Measure(p.Id);
    }

    void Notify()
    {
        if (ui == null || ui.HasThreadAccess) Changed?.Invoke();
        else ui.TryEnqueue(() => Changed?.Invoke());
    }

    // ---- Meshy Land ------------------------------------------------------------------------

    void LoadCatalog()
    {
        JsonObject? catalog = null;
        try { catalog = JsonNode.Parse(File.ReadAllBytes(Path.Combine(Page, "catalog.json"))) as JsonObject; } catch { }
        if (catalog?["games"] is not JsonArray games)
        {
            Problem = "The bundled catalog is missing";
            return;
        }
        foreach (var node in games)
        {
            if (node is not JsonObject g || J.S(g["slug"]) is not { } slug || J.S(g["entry"]) == null || J.S(g["playUrl"]) == null || J.S(g["source"]) != "meshy.land") continue;
            entries[slug] = g;
            Titles.Add(new Title(slug, J.S(g["title"]) ?? slug, J.S(g["author"]) ?? "", J.S(g["genre"]) ?? "",
                J.S(g["start"]) ?? J.S(g["description"]) ?? "", J.S(g["renderer"]) ?? "webgpu", J.S(g["pageUrl"]), J.B(g["multiplayer"])));
            // windows/build.ts writes the catalog's covers out as JPEG (WebP needs a codec Windows may not have).
            var cover = Path.Combine(Page, "covers", slug + ".jpg");
            if (File.Exists(cover)) Covers[slug] = cover;
        }
    }

    /// What the page needs to open a Meshy Land title.
    public Launch Launch(Title title)
    {
        if (!entries.TryGetValue(title.Id, out var entry) || J.S(entry["playUrl"]) is not { } play || !Uri.TryCreate(play, UriKind.Absolute, out var url)
            || J.S(entry["entry"]) is not { } main || J.S(entry["entrySha256"]) is not { } sha)
            throw new Failure($"{title.Name} is not in this build's catalog");
        JsonObject? revision = null;
        try { revision = JsonNode.Parse(File.ReadAllBytes(Path.Combine(Page, "plans", sha + ".json"))) as JsonObject; } catch { }
        if (revision?["modules"] is not JsonObject modules || J.S(modules[main]?["sha256"]) != sha) throw new Failure("Missing verified game revision");
        var game = (JsonObject)entry.DeepClone();
        game["revision"] = revision.DeepClone();
        var b = new Uri(url, ".");
        var pins = new Dictionary<Uri, string>();
        foreach (var (path, plan) in modules)
            if (J.S(plan?["sha256"]) is { } s && Uri.TryCreate(url, path, out var u)) pins[u] = s;
        if (revision["files"] is JsonObject pageFiles)
            foreach (var (path, plan) in pageFiles)
                if (J.S(plan?["sha256"]) is { } sha256 && Uri.TryCreate(url, path, out var file) && file.AbsoluteUri.StartsWith(b.AbsoluteUri)) pins.TryAdd(file, sha256);
        if (revision["metadata"] is JsonObject metadata)
            foreach (var (name, s) in metadata)
                if (name.EndsWith(".json") && J.S(s) is { } digest && Uri.TryCreate(url, name, out var u) && u.AbsoluteUri.StartsWith(b.AbsoluteUri)) pins[u] = digest;
        return new Launch(title.Id, title.Name, game, url, title.Renderer, new Resources.Scope.Hosted(b), pins, 0);
    }

    // ---- GitHub projects --------------------------------------------------------------------

    static string ProjectsFile => Path.Combine(Paths.Support, "projects.json");
    static string FilesCopy(Project p) => Path.Combine(Paths.Packages, p.Repo.Replace("/", "__") + ".files.json");

    void LoadProjects()
    {
        List<Project> list = [];
        try { list = JsonSerializer.Deserialize<List<Project>>(File.ReadAllText(ProjectsFile)) ?? []; } catch { }
        var edinburgh = ThreeRT.Project.Edinburgh();
        var i = list.FindIndex(p => p.Id.Equals(edinburgh.Id, StringComparison.OrdinalIgnoreCase));
        if (i >= 0) { list[i].Featured = true; list[i].Input ??= edinburgh.Input; } else list.Insert(0, edinburgh);
        Projects = list;
        var featured = Path.Combine(Program.Resources, "featured", "edinburghrt.jpg");
        if (File.Exists(featured)) Covers[edinburgh.Id] = featured;
        foreach (var p in list) if (!Covers.ContainsKey(p.Id) && p.Poster != null) Covers[p.Id] = p.Poster;
    }

    void SaveProjects()
    {
        try { File.WriteAllText(ProjectsFile, JsonSerializer.Serialize(Projects, new JsonSerializerOptions { WriteIndented = true })); } catch { }
    }

    public Project? Project(string id) => Projects.FirstOrDefault(p => p.Id.Equals(id, StringComparison.OrdinalIgnoreCase));

    /// A title's or project's `input` (android/INPUT.md), for admission; null when it declares none.
    public JsonNode? Input(string id) => entries.TryGetValue(id, out var entry) ? entry["input"] : Project(id)?.Input;

    /// Whether this PC can play a title or project, and how (Page.Capabilities, the keyboard mode).
    public Admission Admit(string id)
    {
        var caps = ThreeRT.Page.Capabilities();
        return InputModel.Admit(Input(id), caps, InputModel.Mode(caps, "keyboard"));
    }

    /// "owner/repo", "github.com/owner/repo", an https://github.com address or a threert:// link → "owner/repo".
    public static string? Repo(string text)
    {
        var s = text.Trim();
        foreach (var prefix in new[] { "threert://", "threerts://", "https://", "http://" })
            if (s.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) s = s[prefix.Length..];
        if (s.StartsWith("www.", StringComparison.OrdinalIgnoreCase)) s = s[4..];
        if (s.StartsWith("github.com/", StringComparison.OrdinalIgnoreCase)) s = s["github.com/".Length..];
        var parts = s.Split('/', StringSplitOptions.RemoveEmptyEntries).Take(2).ToArray();
        if (parts.Length != 2) return null;
        var name = parts[1].EndsWith(".git") ? parts[1][..^4] : parts[1];
        var ok = new Regex("^[A-Za-z0-9._-]+$");
        if (!ok.IsMatch(parts[0]) || !ok.IsMatch(name)) return null;
        return parts[0] + "/" + name;
    }

    /// Reads a repository's threert.json and adds (or updates) the project.
    public async Task<Project> Add(string repo)
    {
        var manifest = await FetchManifest(repo);
        var p = Project("github.com/" + repo)?.Copy() ?? new Project { Repo = repo, Name = repo.Split('/').Last() };
        Apply(manifest, p);
        var i = Projects.FindIndex(q => q.Id.Equals(p.Id, StringComparison.OrdinalIgnoreCase));
        if (i >= 0) Projects[i] = p; else Projects.Add(p);
        if (!Covers.ContainsKey(p.Id) && p.Poster != null) Covers[p.Id] = p.Poster;
        SaveProjects();
        Notify();
        return p;
    }

    static void Apply(JsonObject m, Project p)
    {
        if (J.S(m["name"]) is { Length: > 0 } name) p.Name = name;
        if (J.S(m["description"]) is { } d) p.Summary = d;
        if (J.S(m["renderer"]) is { } r) p.Renderer = r;
        if (J.S(m["package"]) is { } pkg) p.Package = pkg;
        if (J.S(m["web"]) is { } web) p.Web = web;
        if (J.S(m["version"]) is { } v) p.Version = v;
        if (m["input"] is JsonObject input) p.Input = (JsonObject)input.DeepClone();
        if (J.I(m["resolution"]) is { } res) p.Resolution = res;
        if (J.S(m["poster"]) is { } poster)
            p.Poster = poster.StartsWith("https://") ? poster : $"https://raw.githubusercontent.com/{p.Repo}/HEAD/" + poster.Trim('/');
    }

    static async Task<JsonObject> FetchManifest(string repo)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, $"https://raw.githubusercontent.com/{repo}/HEAD/threert.json");
        request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
        using var response = await Http.Client.SendAsync(request);
        var status = (int)response.StatusCode;
        if (status == 404) throw new Failure($"github.com/{repo} has no threert.json at its root");
        if (status != 200) throw new Failure($"GitHub answered HTTP {status} for {repo}");
        try { return JsonNode.Parse(await response.Content.ReadAsStringAsync()) as JsonObject ?? throw new Failure("not an object"); }
        catch (Exception e) { throw new Failure($"{repo}'s threert.json is not valid: {e.Message}"); }
    }

    /// Fresh manifests for every project (quietly: the library works offline).
    public async Task Refresh()
    {
        foreach (var p in Projects.ToList())
        {
            try
            {
                var m = await FetchManifest(p.Repo);
                var i = Projects.FindIndex(q => q.Id == p.Id);
                if (i < 0) continue;
                var q = Projects[i].Copy();
                Apply(m, q);
                Projects[i] = q;
                if (!Covers.ContainsKey(q.Id) && q.Poster != null) Covers[q.Id] = q.Poster;
            }
            catch { }
        }
        SaveProjects();
        Notify();
    }

    public void Remove(Project p)
    {
        if (p.Featured) return;
        Projects.RemoveAll(q => q.Id == p.Id);
        try { File.Delete(FilesCopy(p)); } catch { }
        SaveProjects();
        Notify();
    }

    public bool IsInstalled(Project p) => p.Installed != null && File.Exists(FilesCopy(p));

    /// Brings an installed project up to its published package: reads files.json (briefly; offline, the installed
    /// copy plays) and, when it changed, downloads the files the new one adds.
    public async Task UpdateIfNeeded(string id)
    {
        if (Project(id) is not { } p || !IsInstalled(p) || p.FilesUrl is not { } filesUrl) return;
        try
        {
            using var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(6));
            using var request = new HttpRequestMessage(HttpMethod.Get, filesUrl);
            request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
            using var response = await Http.Client.SendAsync(request, cancel.Token);
            if ((int)response.StatusCode != 200) return;
            var data = await response.Content.ReadAsByteArrayAsync(cancel.Token);
            if (Hash.Hex(data) == p.Installed) return;
            PackageFiles.Parse(data);
        }
        catch { return; }
        try { await Install(id); } catch { }
    }

    /// Downloads the project's package: files.json, then every file it lists (checked against its digest).
    public async Task Install(string id)
    {
        var p = Project(id);
        if (p?.FilesUrl is not { } filesUrl) throw new Failure("This project has not published a ThreeRT package yet");
        var install = new Install();
        Installs[id] = install;
        Notify();
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, filesUrl);
            request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
            using var response = await Http.Client.SendAsync(request);
            if ((int)response.StatusCode != 200) throw new Failure($"No package at {filesUrl.AbsoluteUri}");
            var data = await response.Content.ReadAsByteArrayAsync();
            var files = PackageFiles.Parse(data);
            var digest = Hash.Hex(data);
            // Progress counts bytes over the network: each file's compressed length where its server compresses it.
            var size = p.Size is { } known && known.Digest == digest ? known : await Probe(files, filesUrl, digest);
            if (size != p.Size)
            {
                var k = Projects.FindIndex(q => q.Id == id);
                if (k >= 0) { var q = Projects[k].Copy(); q.Size = size; Projects[k] = q; }
            }
            long Moves(string path, PackageFiles.File f) => size.Files.TryGetValue(path, out var n) ? n : f.Bytes;
            install.Total = files.Files.Sum(f => Moves(f.Key, f.Value));
            install.Exact = size.Exact;
            var missing = files.Files.Where(f => !Blobs.Has(f.Value.Sha256)).ToList();
            foreach (var (path, _) in missing)
                if (!Uri.TryCreate(filesUrl, path, out var u) || u.Host != filesUrl.Host) throw new Failure("The package lists a file outside its own site");
            Interlocked.Exchange(ref install.Done, files.Files.Where(f => Blobs.Has(f.Value.Sha256)).Sum(f => Moves(f.Key, f.Value)));
            Notify();
            var queue = new System.Collections.Concurrent.ConcurrentQueue<KeyValuePair<string, PackageFiles.File>>(missing);
            using var cancel = new CancellationTokenSource();
            var last = DateTime.UtcNow;
            async Task Worker()
            {
                while (queue.TryDequeue(out var item))
                {
                    var url = new Uri(filesUrl, item.Key);
                    // The stream gives decoded bytes; each file's share of its transfer size stands for them.
                    long moves = Moves(item.Key, item.Value), decoded = 0, counted = 0;
                    var file = await Http.Download(url.AbsoluteUri, cancel.Token, n =>
                    {
                        decoded += n;
                        var now = item.Value.Bytes > 0 ? Math.Min(moves, decoded * moves / item.Value.Bytes) : 0;
                        Interlocked.Add(ref install.Done, now - counted);
                        counted = now;
                        if ((DateTime.UtcNow - last).TotalMilliseconds > 200) { last = DateTime.UtcNow; Notify(); }
                    });
                    Interlocked.Add(ref install.Done, moves - counted);
                    if (!Blobs.Adopt(file, item.Value.Sha256))
                    {
                        try { File.Delete(file); } catch { }
                        throw new Failure($"{Path.GetFileName(url.AbsolutePath)} does not match the package's digest");
                    }
                }
            }
            try { await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => Task.Run(Worker))); }
            catch { cancel.Cancel(); throw; }
            if (files.Files.Values.Any(f => !Blobs.Has(f.Sha256))) throw new Failure("Some of the package's files did not arrive");
            await File.WriteAllBytesAsync(FilesCopy(p), data);
            var i = Projects.FindIndex(q => q.Id == id);
            if (i >= 0)
            {
                var q = Projects[i].Copy();
                q.Installed = digest;
                q.Bytes = files.Total;
                if (files.Version != null) q.Version = files.Version;
                Projects[i] = q;
            }
            SaveProjects();
            Installs.Remove(id);
            Notify();
        }
        catch (Exception e)
        {
            install.Failure = e.Message;
            Notify();
            throw;
        }
    }

    /// Measures the published package of a project (PackageSize), once per files.json: one request when it has not
    /// changed, a HEAD per file when it has. Quietly: without a network the library shows no size.
    public async Task Measure(string id)
    {
        if (Project(id)?.FilesUrl is not { } filesUrl || !measuring.Add(id)) return;
        try
        {
            using var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            using var request = new HttpRequestMessage(HttpMethod.Get, filesUrl);
            request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
            using var response = await Http.Client.SendAsync(request, cancel.Token);
            if ((int)response.StatusCode != 200) return;
            var data = await response.Content.ReadAsByteArrayAsync(cancel.Token);
            var files = PackageFiles.Parse(data);
            var digest = Hash.Hex(data);
            if (Project(id)?.Size?.Digest == digest) return;
            var size = await Probe(files, filesUrl, digest);
            var i = Projects.FindIndex(q => q.Id == id);
            if (i < 0) return;
            var p = Projects[i].Copy();
            p.Size = size;
            Projects[i] = p;
            SaveProjects();
            Notify();
        }
        catch { }
        finally { measuring.Remove(id); }
    }
    readonly HashSet<string> measuring = new();

    /// A HEAD for each file of a package (8 at a time): the bytes a download of it moves (PackageSize).
    public static async Task<PackageSize> Probe(PackageFiles files, Uri filesUrl, string digest)
    {
        var sizes = new System.Collections.Concurrent.ConcurrentDictionary<string, long>();
        var exact = true;
        using var gate = new SemaphoreSlim(8);
        await Task.WhenAll(files.Files.Select(async f =>
        {
            await gate.WaitAsync();
            try
            {
                var length = Uri.TryCreate(filesUrl, f.Key, out var url) && url.Host == filesUrl.Host ? await Http.EncodedLength(url, f.Value.Bytes) : null;
                if (length == null) exact = false;
                sizes[f.Key] = length ?? f.Value.Bytes;
            }
            finally { gate.Release(); }
        }));
        return new PackageSize { Digest = digest, Transfer = sizes.Values.Sum(), Disk = files.Total, Exact = exact, Files = new(sizes) };
    }

    /// Removes a project's downloaded files (blobs no other package lists stay until the cache is cleared).
    public void Uninstall(string id)
    {
        var i = Projects.FindIndex(q => q.Id == id);
        if (i < 0) return;
        try { File.Delete(FilesCopy(Projects[i])); } catch { }
        var q = Projects[i].Copy();
        q.Installed = null;
        q.Bytes = null;
        Projects[i] = q;
        SaveProjects();
        Notify();
    }

    /// What the page needs to open an installed project.
    public Launch Launch(Project p)
    {
        byte[] data;
        try { data = File.ReadAllBytes(FilesCopy(p)); } catch { throw new Failure($"{p.Name} is not installed"); }
        if (p.FilesUrl is not { } filesUrl) throw new Failure($"{p.Name} is not installed");
        var files = PackageFiles.Parse(data);
        if (!Uri.TryCreate(filesUrl, files.Html ?? "index.html", out var index)) throw new Failure("Invalid package");
        var pins = new Dictionary<Uri, string>();
        foreach (var (path, file) in files.Files)
            if (Uri.TryCreate(filesUrl, path, out var u) && u.Host == filesUrl.Host) pins[u] = file.Sha256;
        foreach (var (path, plan) in files.Modules)
            if (J.S(plan?["sha256"]) is { } sha && Uri.TryCreate(index, path, out var u)) pins[u] = sha;
        var renderer = files.Renderer ?? p.Renderer;
        var game = new JsonObject
        {
            ["slug"] = p.Id, ["id"] = p.Id, ["title"] = p.Name, ["author"] = p.Owner, ["entry"] = files.Entry,
            ["renderer"] = renderer,
            ["revision"] = new JsonObject { ["modules"] = files.Modules.DeepClone() },
        };
        if (p.Input != null) game["input"] = p.Input.DeepClone();
        if (files.Hybrid != null) game["hybrid"] = files.Hybrid.DeepClone();
        var origin = new Uri($"https://{filesUrl.Host}/");
        return new Launch(p.Id, p.Name, game, index, renderer, new Resources.Scope.Package(origin, new Uri(filesUrl, ".")), pins, files.Resolution ?? p.Resolution ?? 0)
        {
            Bytes = files.Total,
        };
    }

    /// Bytes the downloaded packages and pinned files take.
    public long CacheSize() => Blobs.Size();

    public void ClearCache()
    {
        Blobs.Clear();
        Http.ClearCache();
        Projects = Projects.Select(p => { var q = p.Copy(); q.Installed = null; q.Bytes = null; return q; }).ToList();
        try { Directory.Delete(Paths.Packages, true); } catch { }
        SaveProjects();
        Notify();
    }
}

/// What was played last, newest first.
public static class Recents
{
    public static void Played(string id)
    {
        var list = Preferences.Shared.Recents;
        list.Remove(id);
        list.Insert(0, id);
        if (list.Count > 12) list.RemoveRange(12, list.Count - 12);
        Preferences.Shared.Save();
    }
}

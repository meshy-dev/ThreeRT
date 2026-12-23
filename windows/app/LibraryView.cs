// The library (the featured project, projects from GitHub, Meshy Land's titles when Settings turns them on) and a
// title's page. Built in code
// from UI.cs's parts, rebuilt when the library changes. macos/ThreeRT/LibraryView.swift is the same on macOS.
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;

namespace ThreeRT;

public static class Format
{
    public static string Bytes(long n)
    {
        string[] units = ["bytes", "KB", "MB", "GB", "TB"];
        double v = n;
        var i = 0;
        while (v >= 1000 && i < units.Length - 1) { v /= 1000; i++; }
        return i == 0 ? $"{n} bytes" : $"{v:0.#} {units[i]}";
    }

    public static string Capitalized(string s) => string.Join(' ', s.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(w => char.ToUpperInvariant(w[0]) + w[1..]));
}

public sealed class LibraryView
{
    readonly MainWindow window;
    public readonly ScrollViewer Root = new() { HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
    readonly Grid column = new() { HorizontalAlignment = HorizontalAlignment.Center, Padding = new Thickness(0, 28, 0, 56) };
    Library Library => Library.Shared;

    public LibraryView(MainWindow window)
    {
        this.window = window;
        Root.Content = column;
        Root.SizeChanged += (_, _) => Width();
        Refresh();
    }

    void Width() => column.Width = Math.Max(320, Math.Min(1180, Root.ActualWidth - 56));

    public void Refresh()
    {
        var stack = UI.V(0);
        if (Library.Projects.FirstOrDefault(p => p.Featured) is { } featured)
        {
            var hero = Hero(featured);
            hero.Margin = new Thickness(0, 0, 0, 40);
            stack.Children.Add(hero);
        }
        var github = SectionHead("From GitHub", "Any repository with a threert.json and a published package opens here", null);
        github.Margin = new Thickness(0, 0, 0, 14);
        stack.Children.Add(github);
        var projects = new AdaptiveGrid { Min = 240, Spacing = 16 };
        foreach (var p in Library.Projects)
        {
            var said = Library.Admit(p.Id).Badge;
            projects.Children.Add(Card(p.Id, p.Name, p.Repo, said.Length > 0 ? said : p.Renderer == "hybrid" ? "Ray traced" : null, said.Length == 0 && p.Renderer == "hybrid"));
        }
        projects.Children.Add(AddCard());
        stack.Children.Add(projects);
        // Off by default (Settings → Library → Meshy Land games).
        if (Preferences.Shared.MeshyLand)
        {
            if (Library.Problem != null) stack.Children.Add(Notice(Library.Problem, Tone.Fault));
            var meshy = SectionHead("Meshy Land", "three.js games from meshy.land, checked for ThreeRT · keyboard and mouse, or a controller", Library.Titles.Count);
            meshy.Margin = new Thickness(0, 40, 0, 14);
            stack.Children.Add(meshy);
            var titles = new AdaptiveGrid { Min = 240, Spacing = 16 };
            foreach (var t in Library.Titles)
            {
                var said = Library.Admit(t.Id).Badge;
                titles.Children.Add(Card(t.Id, t.Name, string.Join(" · ", new[] { t.Author, Format.Capitalized(t.Genre) }.Where(s => s.Length > 0)),
                    said.Length > 0 ? said : t.Multiplayer ? "Online" : null, false));
            }
            stack.Children.Add(titles);
        }
        column.Children.Clear();
        column.Children.Add(stack);
        Width();
    }

    static FrameworkElement SectionHead(string title, string? note, int? count)
    {
        var head = UI.H(10, UI.Text(title, 20, true));
        if (count is { } n) head.Children.Add(UI.Text($"{n}", 14, false, Ink.Faint));
        head.Children[^1].SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Bottom);
        var v = UI.V(4, head);
        if (note != null) v.Children.Add(UI.Caption(note));
        return v;
    }

    public static Border Notice(string text, Tone tone, string? action = null, Action? act = null)
    {
        var (wash, ink) = tone switch
        {
            Tone.Warn => (0xf2b43cU, Ink.WarnText),
            Tone.Fault => (0xf0605aU, Ink.FaultText),
            Tone.Light => (0xffb454U, Ink.Tungsten),
            _ => (0xece8e1U, Ink.Bone2),
        };
        var glyph = tone is Tone.Warn or Tone.Fault ? Glyph.Warning : Glyph.Sparkle;
        var left = UI.H(10, UI.Icon(glyph, 13, ink), UI.Text(text, 13, false, tone == Tone.Plain ? Ink.Bone2 : ink, lines: 4));
        var row = new Grid { ColumnSpacing = 12 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        ((TextBlock)left.Children[1]).TextWrapping = TextWrapping.Wrap;
        row.Children.Add(left);
        if (action != null && act != null) row.Children.Add(UI.Button(action, null, Kind.Ghost, act, inset: true).At(1));
        return new Border
        {
            Child = row,
            Padding = new Thickness(14, 10, 10, 10),
            CornerRadius = new CornerRadius(Ink.Radius.Card),
            Background = new SolidColorBrush(Ink.C(wash, tone == Tone.Plain ? 0.04 : 0.08)),
            BorderBrush = new SolidColorBrush(Ink.C(wash, tone == Tone.Plain ? 0.1 : 0.25)),
            BorderThickness = new Thickness(1),
        };
    }

    FrameworkElement Hero(Project project)
    {
        var g = new Grid { Height = 420, CornerRadius = new CornerRadius(Ink.Radius.Card), BorderBrush = Ink.Hairline, BorderThickness = new Thickness(1) };
        g.Children.Add(UI.Picture(Library.Covers.GetValueOrDefault(project.Id), 56, Ink.Radius.Card));
        g.Children.Add(new Rectangle
        {
            Fill = new LinearGradientBrush
            {
                StartPoint = new(0, 1), EndPoint = new(1, 0),
                GradientStops =
                {
                    new GradientStop { Color = Ink.C(0, 0.85), Offset = 0 },
                    new GradientStop { Color = Ink.C(0, 0.45), Offset = 0.5 },
                    new GradientStop { Color = Ink.C(0, 0), Offset = 0.85 },
                },
            },
        });
        var badges = UI.H(8, UI.Badge("Featured"));
        if (project.Renderer == "hybrid") badges.Children.Add(UI.Badge("Hardware ray tracing", Tone.Light));
        var name = UI.Text(project.Name, 40, true);
        name.CharacterSpacing = -25;
        var summary = UI.Text(project.Summary, 14, false, Ink.Bone2, lines: 3);
        summary.MaxWidth = 560;
        summary.HorizontalAlignment = HorizontalAlignment.Left;
        var actions = UI.H(8, PlayButton(project, false), UI.Button("Details", null, Kind.Secondary, () => window.Show(project.Id)));
        if (project.Web is { } web) actions.Children.Add(UI.Button("Web preview", Glyph.Link, Kind.Ghost, () => Open(web)));
        actions.Margin = new Thickness(0, 4, 0, 0);
        var text = UI.V(10, badges, name, summary, actions);
        if (!Library.Installs.ContainsKey(project.Id) && (Library.IsInstalled(project) ? project.UpdateLine : project.Size?.Line) is { } size)
            text.Children.Add(UI.Text(size, 11, false, Ink.Bone2, mono: true));
        text.VerticalAlignment = VerticalAlignment.Bottom;
        text.Margin = new Thickness(28);
        g.Children.Add(text);
        g.Tapped += (_, e) => { if (e.OriginalSource is not Button) window.Show(project.Id); };
        return g;
    }

    public static void Open(string url)
    {
        try { _ = Windows.System.Launcher.LaunchUriAsync(new Uri(url)); } catch { }
    }

    /// Play for an installed project; Download (with its progress) for one that is not.
    public FrameworkElement PlayButton(Project project, bool wide)
    {
        if (Library.Installs.TryGetValue(project.Id, out var install) && install.Failure == null)
        {
            var bar = new ProgressBar { Value = install.Fraction * 100, Maximum = 100, Width = wide ? 220 : 160, Foreground = Ink.Tungsten, VerticalAlignment = VerticalAlignment.Center };
            return UI.H(10, bar, UI.Text(install.Line, 11, false, Ink.Bone2, mono: true));
        }
        if (Library.Admit(project.Id) is { Ok: false } refused) return UI.Badge(refused.Badge, Tone.Warn);
        Button b;
        if (Library.IsInstalled(project)) b = UI.Button(project.Updates ? "Update and play" : "Play", project.Updates ? Glyph.Down : Glyph.Play, Kind.Primary, () => window.Start(project));
        else if (project.FilesUrl == null) return UI.Badge("No package published yet", Tone.Warn);
        else b = UI.Button("Download and play", Glyph.Down, Kind.Primary, () => window.Start(project));
        if (wide) b.HorizontalAlignment = HorizontalAlignment.Stretch;
        return b;
    }

    FrameworkElement Card(string id, string name, string line, string? badge, bool lit)
    {
        var picture = new Aspect { Ratio = 16.0 / 9 };
        picture.Children.Add(UI.Picture(Library.Covers.GetValueOrDefault(id), 40));
        var play = new Border
        {
            Width = 30, Height = 30, CornerRadius = new CornerRadius(15), Background = Ink.Bone,
            Child = UI.Icon(Glyph.Play, 11, Ink.PrimaryText),
            HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Bottom,
            Margin = new Thickness(10), Opacity = 0,
        };
        var top = new Grid();
        top.Children.Add(picture);
        top.Children.Add(play);
        var title = new Grid { ColumnSpacing = 8 };
        title.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        title.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        title.Children.Add(UI.Title(name));
        if (badge != null) title.Children.Add(UI.Badge(badge, lit ? Tone.Light : Tone.Plain).At(1));
        var body = UI.V(4, title, UI.Caption(line, lines: 1));
        body.Padding = new Thickness(12);
        var card = UI.Raised(UI.V(0, top, body));
        card.Child.SetValue(UIElement.ClipProperty, null);
        var button = new Button
        {
            Content = card, Padding = new Thickness(0), BorderThickness = new Thickness(0),
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            VerticalAlignment = VerticalAlignment.Top, CornerRadius = new CornerRadius(Ink.Radius.Card),
        };
        foreach (var k in new[] { "ButtonBackground", "ButtonBackgroundPointerOver", "ButtonBackgroundPressed" }) button.Resources[k] = Ink.Clear;
        foreach (var k in new[] { "ButtonBorderBrush", "ButtonBorderBrushPointerOver", "ButtonBorderBrushPressed" }) button.Resources[k] = Ink.Clear;
        button.Click += (_, _) => window.Show(id);
        button.Hover(on =>
        {
            play.Opacity = on ? 1 : 0;
            card.BorderBrush = on ? Ink.LineStrong : Ink.Hairline;
        });
        AutomationName(button, name);
        return button;
    }

    static void AutomationName(UIElement e, string name) => Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(e, name);

    FrameworkElement AddCard()
    {
        var content = UI.V(10, UI.Icon(Glyph.Add, 20, Ink.Bone2), UI.Title("Add a GitHub project", Ink.Bone2), UI.Caption("owner/repo with a threert.json"));
        foreach (var c in content.Children) c.SetValue(FrameworkElement.HorizontalAlignmentProperty, HorizontalAlignment.Center);
        content.VerticalAlignment = VerticalAlignment.Center;
        var box = new Grid { MinHeight = 200, Background = Ink.BoneA(0.02), CornerRadius = new CornerRadius(Ink.Radius.Card) };
        var dash = new Rectangle { Stroke = Ink.Line, StrokeThickness = 1, StrokeDashArray = { 5, 4 }, RadiusX = Ink.Radius.Card, RadiusY = Ink.Radius.Card };
        box.Children.Add(dash);
        box.Children.Add(content);
        var button = new Button
        {
            Content = box, Padding = new Thickness(0), BorderThickness = new Thickness(0),
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch, VerticalContentAlignment = VerticalAlignment.Stretch,
            VerticalAlignment = VerticalAlignment.Stretch, CornerRadius = new CornerRadius(Ink.Radius.Card),
        };
        foreach (var k in new[] { "ButtonBackground", "ButtonBackgroundPointerOver", "ButtonBackgroundPressed" }) button.Resources[k] = Ink.Clear;
        foreach (var k in new[] { "ButtonBorderBrush", "ButtonBorderBrushPointerOver", "ButtonBorderBrushPressed" }) button.Resources[k] = Ink.Clear;
        button.Click += (_, _) => window.AddProject();
        button.Hover(on => { dash.Stroke = on ? Ink.LineStrong : Ink.Line; box.Background = Ink.BoneA(on ? 0.05 : 0.02); });
        return button;
    }

    // ---------------------------------------------------------------------------------------------- a title's page

    public FrameworkElement Detail(string id)
    {
        var title = Library.Titles.FirstOrDefault(t => t.Id == id);
        var project = Library.Project(id);
        var cover = new Aspect { Ratio = 16.0 / 9, MaxHeight = 520 };
        cover.Children.Add(UI.Picture(Library.Covers.GetValueOrDefault(id), 56, Ink.Radius.Card));
        var coverFrame = new Border { Child = cover, CornerRadius = new CornerRadius(Ink.Radius.Card), BorderBrush = Ink.Hairline, BorderThickness = new Thickness(1) };

        var name = UI.Text(title?.Name ?? project?.Name ?? id, 34, true);
        name.CharacterSpacing = -20;
        var subtitle = title != null
            ? string.Join(" · ", new[] { title.Author.Length > 0 ? "by " + title.Author : null, Format.Capitalized(title.Genre), title.Multiplayer ? "Online" : null }.Where(s => !string.IsNullOrEmpty(s)))
            : project != null ? "github.com/" + project.Repo : "";
        var summary = UI.Text(title?.Summary ?? project?.Summary ?? "", 15, false, Ink.Bone2, lines: 0);
        summary.MaxWidth = 620;
        summary.HorizontalAlignment = HorizontalAlignment.Left;
        summary.LineHeight = 22;
        var left = UI.V(12, name, UI.Text(subtitle, 14, false, Ink.Mute), summary);
        if (project?.Renderer == "hybrid")
            left.Children.Add(Notice("Hybrid ray tracing: three.js draws the picture, the GPU's ray queries trace shadows, reflections and indirect light. Toggle it with Ctrl+Shift+T while playing.", Tone.Plain));
        if (project?.Problem is { } problem)
            left.Children.Add(Notice($"The published version can't be opened here. {problem}" + (Library.IsInstalled(project) ? ". Play opens the installed copy." : ""), Tone.Warn));
        if (Library.Installs.TryGetValue(id, out var install) && install.Failure != null) left.Children.Add(Notice(install.Failure, Tone.Fault));
        // Why it can't be played here, or how it plays when not the PC's own way (android/INPUT.md).
        var admission = Library.Admit(id);
        if (admission.Detail.Length > 0) left.Children.Add(Notice(admission.Detail, admission.Ok ? Tone.Plain : Tone.Warn));

        var right = UI.V(10);
        right.Width = 280;
        if (title != null)
        {
            var play = UI.Button("Play", Glyph.Play, Kind.Primary, () => window.Play(title.Id));
            play.HorizontalAlignment = HorizontalAlignment.Stretch;
            play.IsEnabled = admission.Ok;
            right.Children.Add(play);
            if (title.Page != null) right.Children.Add(LinkLine(Glyph.Link, "On Meshy Land", title.Page));
            right.Children.Add(Facts([("Renderer", title.Renderer == "webgl" ? "three.js WebGL → WebGPU" : "three.js WebGPU"), ("Controls", "Keyboard and mouse, or a controller"), ("Source", "meshy.land")]));
        }
        if (project != null)
        {
            right.Children.Add(PlayButton(project, true));
            right.Children.Add(LinkLine(Glyph.Branch, project.Repo, project.Page));
            if (project.Web != null) right.Children.Add(LinkLine(Glyph.Link, "Web preview (no ray tracing)", project.Web));
            if (!Library.Installs.ContainsKey(project.Id) && (Library.IsInstalled(project) ? project.UpdateLine : project.Size?.Line) is { } size)
                right.Children.Add(UI.Text(size, 11, false, Ink.Bone2, mono: true));
            var disk = Library.IsInstalled(project) ? project.Bytes : project.Size?.Disk;
            right.Children.Add(Facts([("Renderer", project.Renderer == "hybrid" ? "Hybrid ray tracing" : "three.js WebGPU"), ("Version", (Library.IsInstalled(project) ? project.InstalledVersion : project.Version) ?? "–"),
                ("Download", project.Size?.Download ?? "–"), ("On disk", disk is { } b ? Format.Bytes(b) : "–")]));
            if (Library.IsInstalled(project)) right.Children.Add(UI.Button("Remove download", null, Kind.Ghost, () => Library.Uninstall(project.Id), inset: true));
            if (!project.Featured) right.Children.Add(UI.Button("Remove from library", null, Kind.Ghost, () => { Library.Remove(project); window.Home(); }, inset: true));
        }

        var row = new Grid { ColumnSpacing = 32 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.Children.Add(left);
        row.Children.Add(right.At(1));
        var page = UI.V(24, coverFrame, row);
        var scroll = new ScrollViewer { HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
        var holder = new Grid { HorizontalAlignment = HorizontalAlignment.Center, Padding = new Thickness(0, 28, 0, 56) };
        holder.Children.Add(page);
        scroll.Content = holder;
        scroll.SizeChanged += (_, _) => holder.Width = Math.Max(320, Math.Min(1080, scroll.ActualWidth - 56));
        return scroll;
    }

    static FrameworkElement LinkLine(string glyph, string text, string url)
    {
        var row = new Grid { ColumnSpacing = 8 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(16) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.Children.Add(UI.Icon(glyph, 12, Ink.Bone2));
        row.Children.Add(UI.Caption(text, Ink.Bone2, 1).At(1));
        row.Children.Add(UI.Icon(Glyph.Up, 10, Ink.Bone2).At(2));
        var b = UI.Button("", null, Kind.Ghost, () => Open(url), inset: true);
        b.Content = row;
        b.Height = 30;
        b.HorizontalAlignment = HorizontalAlignment.Stretch;
        b.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        return b;
    }

    static FrameworkElement Facts((string, string)[] rows)
    {
        var v = UI.V(0);
        for (var i = 0; i < rows.Length; i++)
        {
            var r = new Grid { Padding = new Thickness(0, 8, 0, 8) };
            r.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            r.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            r.Children.Add(UI.Caption(rows[i].Item1));
            var value = UI.Caption(rows[i].Item2, Ink.Bone2, 2);
            value.TextAlignment = TextAlignment.Right;
            value.HorizontalAlignment = HorizontalAlignment.Right;
            r.Children.Add(value.At(1));
            v.Children.Add(r);
            if (i < rows.Length - 1) v.Children.Add(new Border { Height = 1, Background = Ink.Hairline });
        }
        v.Padding = new Thickness(12, 0, 12, 0);
        var raised = UI.Raised(v, Ink.Radius.Control);
        raised.Margin = new Thickness(0, 6, 0, 0);
        return raised;
    }
}

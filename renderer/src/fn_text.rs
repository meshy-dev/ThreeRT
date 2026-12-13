//! What the engine reads of a function's WGSL before the kernel is compiled with it: which of the kernel's helpers
//! it calls, which members it reads, which of its result's fields it can change, what it is declared as. Each
//! decides what a scene is built with (an object table that has the objects' matrices, a grid's bindings, a mesh a
//! function moves every frame, the functions a dispatch has), and is decided from the text because the kernel that
//! would know does not exist yet.
//!
//! One reading of the text for all of them: WGSL's tokens. A comment is not code and an identifier is whole, so a
//! name in a comment, or inside a longer name, is not a use. The questions are the functions below; how they are
//! answered can become another way (the compiled module's own call graph) without the places that ask changing.
//!
//! What it is not: a parser. It does not know what a name is bound to (`reads_member(code, "time")` is any `.time`),
//! which errs on the side of the feature being there.

/// A token of WGSL: an identifier (or a keyword), a number, or one character of anything else.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Token<'a> {
    Ident(&'a str),
    Number(&'a str),
    Punct(char),
}

/// The tokens of `text`, without its whitespace and its comments (`// ...`, and `/* ... */`, which nest).
pub fn tokens(text: &str) -> Tokens<'_> {
    Tokens { text, at: 0 }
}

pub struct Tokens<'a> {
    text: &'a str,
    at: usize,
}

fn ident_start(c: char) -> bool {
    c == '_' || c.is_alphabetic()
}

fn ident_part(c: char) -> bool {
    c == '_' || c.is_alphanumeric()
}

impl<'a> Iterator for Tokens<'a> {
    type Item = Token<'a>;

    fn next(&mut self) -> Option<Token<'a>> {
        loop {
            let rest = &self.text[self.at..];
            let c = rest.chars().next()?;
            if c.is_whitespace() {
                self.at += c.len_utf8();
            } else if rest.starts_with("//") {
                self.at += rest.find('\n').unwrap_or(rest.len());
            } else if rest.starts_with("/*") {
                // (One that is not closed runs to the end, as it would for a compiler.)
                let (mut depth, mut k) = (1usize, 2usize);
                while depth > 0 && k < rest.len() {
                    if rest[k..].starts_with("/*") {
                        depth += 1;
                        k += 2;
                    } else if rest[k..].starts_with("*/") {
                        depth -= 1;
                        k += 2;
                    } else {
                        k += rest[k..].chars().next().map_or(1, char::len_utf8);
                    }
                }
                self.at += k;
            } else if ident_start(c) {
                let n = rest.find(|c: char| !ident_part(c)).unwrap_or(rest.len());
                self.at += n;
                return Some(Token::Ident(&rest[..n]));
            } else if c.is_ascii_digit() {
                // A literal with its suffix, its fraction and its exponent (`1.0f`, `1e-3`, `0x1p+4`), as one token:
                // what follows the point of a number is not a member.
                let b = rest.as_bytes();
                let mut n = 1;
                while n < b.len() {
                    let signed = (b[n] == b'+' || b[n] == b'-') && matches!(b[n - 1], b'e' | b'E' | b'p' | b'P');
                    if !(b[n].is_ascii_alphanumeric() || b[n] == b'.' || b[n] == b'_' || signed) {
                        break;
                    }
                    n += 1;
                }
                self.at += n;
                return Some(Token::Number(&rest[..n]));
            } else {
                self.at += c.len_utf8();
                return Some(Token::Punct(c));
            }
        }
    }
}

/// Whether `text` calls the function `name`: the name, whole, then `(`.
pub fn calls(text: &str, name: &str) -> bool {
    let mut before = None;
    tokens(text).any(|t| {
        let call = t == Token::Punct('(') && before == Some(Token::Ident(name));
        before = Some(t);
        call
    })
}

/// Whether any of `texts` calls any of `names`.
pub fn calls_any<'a>(texts: impl IntoIterator<Item = &'a str>, names: &[&str]) -> bool {
    texts.into_iter().any(|text| names.iter().any(|name| calls(text, name)))
}

/// Whether `text` reads a member called `name` of anything: `.name`, whole.
pub fn reads_member(text: &str, name: &str) -> bool {
    let mut before = None;
    tokens(text).any(|t| {
        let read = t == Token::Ident(name) && before == Some(Token::Punct('.'));
        before = Some(t);
        read
    })
}

/// The name of the function `code` declares first: `fn <name>`.
pub fn declared(code: &str) -> Option<&str> {
    let mut t = tokens(code).skip_while(|t| *t != Token::Ident("fn"));
    t.next()?;
    match t.next()? {
        Token::Ident(name) => Some(name),
        _ => None,
    }
}

/// What `text` declares at module scope, each with where its declaration begins: a `fn`, a `struct`, a `const`, a
/// `var`, an `override` or an `alias` outside every brace, by its name.
pub fn declarations(text: &str) -> Vec<(usize, &str)> {
    let mut t = tokens(text);
    let mut all = vec![];
    while let Some(token) = t.next() {
        let len = match token {
            Token::Ident(s) | Token::Number(s) => s.len(),
            Token::Punct(c) => c.len_utf8(),
        };
        all.push((t.at - len, token));
    }
    let (mut out, mut depth) = (vec![], 0usize);
    for (k, &(at, token)) in all.iter().enumerate() {
        match token {
            Token::Punct('{') => depth += 1,
            Token::Punct('}') => depth = depth.saturating_sub(1),
            Token::Ident("fn" | "struct" | "const" | "var" | "override" | "alias") if depth == 0 => {
                // (`var<private> name`: what its template names is not its name.)
                let mut rest = all[k + 1..].iter().map(|&(_, token)| token).peekable();
                if rest.peek() == Some(&Token::Punct('<')) {
                    rest.by_ref().find(|&token| token == Token::Punct('>'));
                }
                if let Some(Token::Ident(name)) = rest.next() {
                    out.push((at, name));
                }
            }
            _ => {}
        }
    }
    out
}

/// The module-scope declaration `at` is in: the last one of `text` that begins at or before it. (Text whose braces
/// do not close declares nothing past them, so a place after such a function is still that function's.)
pub fn declaration_at(text: &str, at: usize) -> Option<&str> {
    declarations(text).into_iter().take_while(|&(begin, _)| begin <= at).last().map(|(_, name)| name)
}

/// The code and the helpers of a scene's functions ((name, code, helpers), as a scene carries them), each a text.
pub fn texts(functions: &[(String, String, String)]) -> impl Iterator<Item = &str> {
    functions.iter().flat_map(|(_, code, helpers)| [code.as_str(), helpers.as_str()])
}

/// Whether a material function's WGSL (`fn mf_<name>(...) -> MatOut { var o = base; ... return o; }`) can change its
/// result's `field`: it names `o.<field>`, or uses `o` otherwise than as `o.<another field>` (a whole assignment, a
/// pointer passed on) beyond its declaration and its return.
pub fn writes_field(code: &str, field: &str) -> bool {
    let t: Vec<Token> = tokens(code).collect();
    let is = |k: usize, token: Token| t.get(k) == Some(&token);
    (0..t.len()).any(|k| {
        if t[k] != Token::Ident("o") {
            return false;
        }
        if is(k + 1, Token::Punct('.')) {
            return is(k + 2, Token::Ident(field));
        }
        let declaration = k > 0 && t[k - 1] == Token::Ident("var") && is(k + 1, Token::Punct('=')) && is(k + 2, Token::Ident("base")) && is(k + 3, Token::Punct(';'));
        let its_return = k > 0 && t[k - 1] == Token::Ident("return") && is(k + 1, Token::Punct(';'));
        !(declaration || its_return)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_comment_is_not_code_and_an_identifier_is_whole() {
        use Token::*;
        let t: Vec<Token> = tokens("let a_1 = b.c(1.0e-3f, 0x1p+4) /* x /* y */ z */ + .5; // tail(\n}").collect();
        assert_eq!(t, [Ident("let"), Ident("a_1"), Punct('='), Ident("b"), Punct('.'), Ident("c"), Punct('('), Number("1.0e-3f"), Punct(','), Number("0x1p+4"), Punct(')'), Punct('+'), Punct('.'), Number("5"), Punct(';'), Punct('}')]);
        assert_eq!(tokens("/* never closed").count(), 0);
        assert_eq!(tokens("a - 1").collect::<Vec<_>>(), [Ident("a"), Punct('-'), Number("1")]);
    }

    #[test]
    fn a_call_is_the_name_whole_then_a_parenthesis() {
        assert!(calls("o.base = object_matrix(i)[3].xyz;", "object_matrix"));
        assert!(calls("let m = object_matrix (\n i);", "object_matrix"), "whitespace between them is not code");
        assert!(!calls("o.base = object_matrix_inverse(i)[3].xyz;", "object_matrix"), "a longer name is another function");
        assert!(!calls("o.base = my_object_matrix(i)[3].xyz;", "object_matrix"));
        assert!(!calls("// object_matrix(i) would need the table\no.base = vec3<f32>(1.0);", "object_matrix"), "a comment is not a call");
        assert!(!calls("/* vgrid(i, lp) */ o.extinction = 1.0;", "vgrid"));
        assert!(!calls("let object_matrix = 1.0;", "object_matrix"), "the name alone is not a call");
        assert!(calls_any(["o.base = vec3<f32>(1.0);", "fn own(i: MatIn) -> u32 { return object_copy_index(i); }"], &["object_matrix", "object_copy_index"]));
        assert!(!calls_any(["o.base = vec3<f32>(1.0);", ""], &["object_matrix", "object_copy_index"]));
    }

    #[test]
    fn a_member_is_read_under_any_name_that_holds_it() {
        assert!(reads_member("p.y += sin(i.time);", "time"));
        assert!(reads_member("let vert = i;\n p.y += sin(vert.time * 2.0);", "time"), "whatever holds the input");
        assert!(!reads_member("p.y += i.timer;", "time"), "a longer name is another member");
        assert!(!reads_member("let time = 1.0; p.y += time;", "time"), "a variable of that name is not the member");
        assert!(!reads_member("p.y += 1.0; // i.time", "time"));
        assert!(!reads_member("p.y += 2.time;", "time"), "what follows a number's point is the number's");
    }

    #[test]
    fn what_a_function_is_declared_as() {
        assert_eq!(declared("fn vf_wave(i: VertIn, mp: array<vec4<f32>, 8>) -> vec3<f32> { return i.p; }"), Some("vf_wave"));
        assert_eq!(declared("// moves the flag\n\n  fn   vf_wave(i: VertIn) -> vec3<f32> { return i.p; }"), Some("vf_wave"), "a comment before it, and how it is spaced, do not change what it is");
        assert_eq!(declared("fn mf_wet(i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }"), Some("mf_wet"));
        assert_eq!(declared("// fn vf_old()\nfn mf_new(i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }"), Some("mf_new"));
        assert_eq!(declared("o.base = vec3<f32>(1.0);"), None);
    }

    #[test]
    fn the_declaration_a_place_is_in() {
        let text = "// fn not_this() {}\nconst K: f32 = 2.0;\nstruct S { a: f32, }\nvar<private> seed: u32;\n@group(0) @binding(1) var<storage, read> rows: array<vec4<f32>>;\nfn helper(x: f32) -> f32 {\n    var y = x; { y *= K; }\n    return y;\n}\nalias V = vec3<f32>;\noverride LIVE: u32 = 0u;\nfn mf_a(i: MatIn) -> MatOut { let fn_like = 1.0; return base; }\n";
        let names: Vec<&str> = declarations(text).into_iter().map(|(_, name)| name).collect();
        assert_eq!(names, ["K", "S", "seed", "rows", "helper", "V", "LIVE", "mf_a"], "a comment declares nothing, a template's names are not the variable's, what a body declares is not the module's");
        let at = |what: &str| text.find(what).unwrap();
        assert_eq!(declaration_at(text, at("y *= K")), Some("helper"));
        assert_eq!(declaration_at(text, at("fn helper")), Some("helper"), "where it begins is its own");
        assert_eq!(declaration_at(text, at("fn_like")), Some("mf_a"));
        assert_eq!(declaration_at(text, at("a: f32")), Some("S"));
        assert_eq!(declaration_at(text, 0), None, "before the first one");
        // A function whose braces do not close: what follows is not seen as declared, and is that function's.
        let open = "fn mf_a(i: MatIn) -> MatOut { if (true) { return base; }\nfn mf_b(i: MatIn) -> MatOut { return base; }\n";
        assert_eq!(declaration_at(open, open.find("fn mf_b").unwrap()), Some("mf_a"));
        // One brace too many closes nothing.
        let shut = "fn mf_a() { } }\nfn mf_b() { }\n";
        assert_eq!(declaration_at(shut, shut.find("fn mf_b").unwrap() - 2), Some("mf_a"));
        assert_eq!(declaration_at(shut, shut.find("mf_b").unwrap()), Some("mf_b"));
    }

    #[test]
    fn the_fields_a_material_function_can_change() {
        let f = |body: &str| format!("fn mf_x(i: MatIn, m: Material, base: MatOut) -> MatOut {{\n    var o = base;\n{body}\n    return o;\n}}\n");
        let wet = f("    let w = std_wet(i);\n    o.base *= mix(1.0, 0.5, w);\n    o.roughness = mix(o.roughness, 0.05, w);");
        assert!(!writes_field(&wet, "emissive") && !writes_field(&wet, "opacity"));
        assert!(writes_field(&wet, "base") && writes_field(&wet, "roughness"));
        assert!(writes_field(&f("    o.emissive = vec3<f32>(1.0);"), "emissive"));
        assert!(writes_field(&f("    o.opacity *= 0.5;"), "opacity"));
        // The whole result, or a pointer to it: any field.
        assert!(writes_field(&f("    o = base;"), "emissive"));
        assert!(writes_field(&f("    helper(&o);"), "opacity"));
        assert!(!writes_field(&f("    let no = 1.0;\n    o.base = vec3<f32>(no);"), "opacity"));
        // Another thing's member of the same name, and a comment, are not the result's field.
        assert!(!writes_field(&f("    let info = m;\n    o.base = info.emissive;"), "emissive"));
        assert!(!writes_field(&f("    // o.emissive is left as it is\n    o.base = vec3<f32>(1.0);"), "emissive"));
        // A declaration that is not the plain one is a use (it is not known what it does).
        assert!(writes_field("fn mf_x(i: MatIn, m: Material, base: MatOut) -> MatOut {\n    var o: MatOut = base;\n    return o;\n}\n", "emissive"));
    }
}

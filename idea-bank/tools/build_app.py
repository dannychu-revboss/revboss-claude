"""Build app/index.html from app/src.html by inlining the RevBoss logo (wordmark takes the text colour)."""
import pathlib, re
root = pathlib.Path(__file__).resolve().parent.parent
logo = (root / "app" / "logo.svg").read_text()
logo = re.sub(r"\s+", " ", logo).replace('width="330" height="73" ', 'class="logo" role="img" aria-label="RevBoss" ')
logo = logo.replace('fill="#33312E"', 'fill="currentColor"')
html = (root / "app" / "src.html").read_text().replace("{{LOGO}}", logo.strip())
(root / "app" / "index.html").write_text(html)
print("built", len(html), "bytes")

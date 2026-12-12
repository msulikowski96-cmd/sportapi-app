# Workflow do włączenia ręcznie

Te pliki trzeba przenieść do `.github/workflows/` (narzędzie, które je przygotowało, nie ma uprawnień do zmiany workflow):

    git mv deploy/workflows/ci.yml .github/workflows/ci.yml
    git mv deploy/workflows/pages.yml .github/workflows/pages.yml
    git rm .github/workflows/jekyll-gh-pages.yml
    git commit -m "Włączenie CI i nowego wdrożenia GitHub Pages" && git push

- `ci.yml` – lint, `npm test` na Node 18/20/22 i build obrazu Dockera przy każdym pushu i PR.
- `pages.yml` – zastępuje `jekyll-gh-pages.yml`; publikuje na GitHub Pages tylko pliki strony.
  Potem w Settings → Pages ustaw **Source: GitHub Actions**.

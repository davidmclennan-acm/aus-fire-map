name: Update and Deploy Fire Map

on:
  push:
    branches: ["main"]
  schedule:
    - cron: "*/10 * * * *"
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: "pages"
  cancel-in-progress: false

jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 3
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - name: Checkout repo
        uses: actions/checkout@v7

      - name: Setup Pages
        id: pages
        uses: actions/configure-pages@v6

      - name: Setup Node.js
        uses: actions/setup-node@v7
        with:
          node-version: "24"

      - name: Fetch and normalise feeds (NSW, ACT, VIC, TAS)
        env:
          PREVIOUS_GEOJSON_URL: "${{ steps.pages.outputs.base_url }}/data/fires.geojson"
        run: node scripts/fetch-fires.mjs

      - name: Package map and data for GitHub Pages
        run: |
          mkdir -p _site/data
          cp index.html _site/index.html
          cp data/fires.geojson _site/data/fires.geojson

      - name: Upload Pages artifact
        uses: actions/upload-pages-artifact@v5
        with:
          path: "_site"

      - name: Deploy to GitHub Pages
        id: deployment
        uses: actions/deploy-pages@v5

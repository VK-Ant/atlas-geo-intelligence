# Documents

Drop `.pdf` files here for automatic loading.
The agent indexes them on startup — users can ask questions via voice.

## How It Works

1. Place any `.pdf` file in this folder
2. Start the server: `python server.py`
3. PDFs are automatically extracted and available for Q&A
4. Users can also upload PDFs via the web UI

## Notes

- Max file size: 20MB per PDF
- Text is extracted using PyMuPDF
- All documents are held in memory (no vector DB needed)
- For production, integrate with SightRAG for embeddings-based retrieval

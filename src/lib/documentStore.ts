// Local, browser-side document storage — placeholder until there's a
// real backend to persist uploads to. Keyed by user email in
// localStorage; each document also carries its upload status to april.

import type { DocumentType } from "./aprilApi";

export interface StoredDocument {
  id: string;
  name: string;
  type: string;
  size: number;
  uploadedAt: string;
  dataUrl: string;
  documentType: DocumentType;
  aprilStatus: "uploading" | "uploaded" | "error";
  aprilDocumentId?: string;
}

function storageKey(email: string): string {
  return `april_documents_${email}`;
}

export function getStoredDocuments(email: string): StoredDocument[] {
  try {
    const raw = localStorage.getItem(storageKey(email));
    return raw ? (JSON.parse(raw) as StoredDocument[]) : [];
  } catch {
    return [];
  }
}

function setStoredDocuments(email: string, docs: StoredDocument[]): void {
  localStorage.setItem(storageKey(email), JSON.stringify(docs));
}

export function addStoredDocument(
  email: string,
  doc: StoredDocument
): StoredDocument[] {
  const docs = [...getStoredDocuments(email), doc];
  setStoredDocuments(email, docs);
  return docs;
}

export function updateStoredDocument(
  email: string,
  id: string,
  patch: Partial<StoredDocument>
): StoredDocument[] {
  const docs = getStoredDocuments(email).map((doc) =>
    doc.id === id ? { ...doc, ...patch } : doc
  );
  setStoredDocuments(email, docs);
  return docs;
}

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

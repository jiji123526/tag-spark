import { useState } from "react";
import { Tag, Work } from "@/lib/types";
import styles from "./WeatherPopup.module.css";

const WORKS_PER_PAGE = 3;

type NewWork = Work & { tags: Tag[] };

type Props = {
  works: NewWork[];
  onClose: () => void;
};

export default function NewWorksPopup({ works, onClose }: Props) {
  const [page, setPage] = useState(0);
  const pageCount = Math.ceil(works.length / WORKS_PER_PAGE);
  const visibleWorks = works.slice(page * WORKS_PER_PAGE, (page + 1) * WORKS_PER_PAGE);

  return (
    <div className={styles.overlay} role="presentation">
      <div
        className={styles.popup}
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-works-title"
      >
        <div className={styles.popupBody}>
          <div className={styles.emoji} aria-hidden="true">✨</div>
          <p className={styles.message} id="new-works-title">새로 추가된 작품이 있어요</p>
          <p className={styles.subtitle}>최근 7일 안에 등록된 작품을<br />확인해보세요.</p>
        </div>
        <div className={`${styles.workList} ${styles.newWorkList}`}>
          {visibleWorks.map((work) => (
            <a
              key={work.id}
              href={work.source_url}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.workItem}
            >
              <span className={styles.workTitle}>{work.title}</span>
              <span className={styles.workAuthor}>{work.author}</span>
              {work.tags.length > 0 && (
                <span className={styles.workTags}>#{work.tags.map((tag) => tag.name).join(", ")}</span>
              )}
            </a>
          ))}
        </div>
        {pageCount > 1 && (
          <div className={styles.pagination} aria-label="새 작품 페이지 이동">
            <button
              className={styles.pageButton}
              onClick={() => setPage((current) => Math.max(0, current - 1))}
              disabled={page === 0}
              aria-label="이전 작품"
              type="button"
            >
              &lt;
            </button>
            <span className={styles.pageIndicator}>{page + 1} / {pageCount}</span>
            <button
              className={styles.pageButton}
              onClick={() => setPage((current) => Math.min(pageCount - 1, current + 1))}
              disabled={page === pageCount - 1}
              aria-label="다음 작품"
              type="button"
            >
              &gt;
            </button>
          </div>
        )}
        <div className={styles.buttons}>
          <button className={styles.accept} onClick={onClose} type="button">확인</button>
        </div>
      </div>
    </div>
  );
}

import React, { useState, useEffect } from 'react';

interface PiecePhotoProps {
  src?: string | null;
  brand?: string;
  alt: string;
  className?: string;
  placeholderClassName?: string;
  initialClassName?: string;
  loading?: 'lazy' | 'eager';
}

export const PiecePhoto: React.FC<PiecePhotoProps> = ({
  src,
  brand,
  alt,
  className = 'w-full h-full object-cover',
  placeholderClassName = 'w-full h-full',
  initialClassName = 'text-xl',
  loading
}) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const initial = ((brand || alt || '?').trim().charAt(0) || '?').toUpperCase();

  if (!src || failed) {
    return (
      <div
        className={`${placeholderClassName} flex items-center justify-center bg-gradient-to-br from-[#3D1429] to-[#230A17] text-accent-pale font-serif italic font-semibold select-none`}
        title={brand || alt}
        aria-label={alt}
      >
        <span className={initialClassName}>{initial}</span>
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      className={className}
      loading={loading}
      onError={() => setFailed(true)}
    />
  );
};
